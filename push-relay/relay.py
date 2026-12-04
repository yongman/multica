"""Standalone, single-upstream Android notification relay. No Multica server imports."""
import asyncio
import base64
import hashlib
import hmac
import ipaddress
import json
import math
import os
import random
import re
import socket
import sqlite3
import time
import unicodedata
import uuid
from email.utils import parsedate_to_datetime
from contextlib import suppress
from dataclasses import dataclass
from datetime import datetime
from urllib.parse import urlencode, urlsplit

import aiohttp
from aiohttp import web
from cryptography.hazmat.primitives.ciphers.aead import AESGCM


PREVIEW_RESPONSE_LIMIT = 512 * 1024
PREVIEW_TIMEOUT = 2
PREVIEW_SUMMARY_LIMIT = 220


def uid(value):
    if not isinstance(value, str) or str(uuid.UUID(value)) != value:
        raise ValueError("invalid UUID")
    return value


def timestamp(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()


def clean_preview_text(value, limit):
    if not isinstance(value, str):
        return ""
    cleaned = "".join(" " if unicodedata.category(char).startswith("C") else char for char in value)
    return " ".join(cleaned.split())[:limit].strip()


def clean_preview_summary(value, limit=PREVIEW_SUMMARY_LIMIT):
    """Convert a comment/message body into a short, notification-safe summary."""
    if not isinstance(value, str):
        return ""
    text = value.replace("\r\n", "\n").replace("\r", "\n")
    # Keep readable link text, including Multica mention links, while dropping
    # the target URL and any opaque mention identifier.
    text = re.sub(r"\[([^\]]+)\]\([^)\n]*\)", r"\1", text)
    # Remove fenced-code markers, heading/quote markers and table separators.
    text = re.sub(r"(?m)^\s*(`{3,}|~{3,})[^\n]*$", "", text)
    text = re.sub(r"(?m)^\s{0,3}#{1,6}\s*", "", text)
    text = re.sub(r"(?m)^\s*>\s?", "", text)
    text = re.sub(r"(?m)^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$", "", text)
    text = text.replace("`", "")
    # These characters are formatting noise in the compact notification view.
    text = re.sub(r"[*_~]", "", text)
    text = "".join(" " if unicodedata.category(char).startswith("C") else char for char in text)
    text = " ".join(text.split()).strip()
    if len(text) <= limit:
        return text
    return text[:max(1, limit - 1)].rstrip() + "…"


def origin(value, private=False):
    p = urlsplit(value)
    if (p.scheme != "https" and not (private and p.scheme == "http")) or not p.hostname or p.username or p.password or p.query or p.fragment or p.path not in ("", "/"):
        raise ValueError("upstream must be an HTTPS origin without credentials or path")
    return value.rstrip("/")


@dataclass(frozen=True)
class Config:
    upstream: str
    backend_id: str
    project_id: str
    package_name: str
    key: bytes
    database: str = "relay.sqlite3"
    allow_private: bool = False
    ttl: int = 900
    poll: int = 60

    def __post_init__(self):
        origin(self.upstream, self.allow_private)
        uid(self.backend_id)
        if len(self.key) != 32 or not 60 <= self.ttl <= 3600 or self.poll < 1:
            raise ValueError("invalid encryption key, TTL or poll interval")
        if not re.fullmatch(r"[a-z0-9-]{4,100}", self.project_id):
            raise ValueError("invalid Firebase project ID")
        if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+", self.package_name):
            raise ValueError("invalid Android package")

    @classmethod
    def env(cls):
        return cls(upstream=os.environ["RELAY_UPSTREAM"].rstrip("/"),
                   backend_id=os.environ["RELAY_BACKEND_ID"], project_id=os.environ["RELAY_FCM_PROJECT"],
                   package_name=os.environ["RELAY_PACKAGE"], key=base64.b64decode(os.environ["RELAY_KEY"], validate=True),
                   database=os.getenv("RELAY_DATABASE", "relay.sqlite3"),
                   allow_private=os.getenv("RELAY_ALLOW_PRIVATE") == "true")


class PublicResolver(aiohttp.abc.AbstractResolver):
    """Validate the actual addresses used by the connector, not a preflight DNS lookup."""
    def __init__(self, allow_private=False):
        self.delegate = aiohttp.resolver.ThreadedResolver()
        self.allow_private = allow_private

    async def resolve(self, host, port=0, family=socket.AF_INET):
        # aiohttp bypasses resolvers for literal IPs; Config separately checks those.
        records = await self.delegate.resolve(host, port, family)
        if not self.allow_private and any(not ipaddress.ip_address(r["host"]).is_global for r in records):
            raise OSError("private upstream address denied")
        return records

    async def close(self):
        await self.delegate.close()


class UpstreamError(Exception):
    def __init__(self, status):
        self.status = status


class Upstream:
    def __init__(self, config, session):
        self.config, self.session = config, session
        host = urlsplit(config.upstream).hostname
        try:
            address = ipaddress.ip_address(host)
        except ValueError:
            address = None
        if address and not config.allow_private and not address.is_global:
            raise ValueError("private upstream address denied")

    async def get(self, token, path, workspace=None, max_bytes=8 * 1024 * 1024):
        headers = {"Authorization": "Bearer " + token}
        if workspace:
            headers["X-Workspace-ID"] = uid(workspace)
        async with self.session.get(self.config.upstream + path, headers=headers, allow_redirects=False) as res:
            if res.status != 200:
                raise UpstreamError(res.status)
            # A broken upstream must not exhaust relay memory.
            body = bytearray()
            async for chunk in res.content.iter_chunked(64 * 1024):
                body.extend(chunk)
                if len(body) > max_bytes:
                    raise ValueError("upstream response too large")
            return json.loads(body)

    async def identity(self, token):
        if not isinstance(token, str) or token.startswith(("mat_", "mdt_")):
            raise UpstreamError(401)
        me = await self.get(token, "/api/me")
        return uid(me["id"])

    async def messages(self, token, ws, session, cutoff, max_bytes=8 * 1024 * 1024):
        query = {"limit": "100"}
        result = []
        for _ in range(20):
            path = f"/api/chat/sessions/{uid(session)}/messages/page?" + urlencode(query)
            if max_bytes == 8 * 1024 * 1024:
                # Preserve the small test/embedding seam used by older relay
                # integrations that override get(token, path, workspace).
                page = await self.get(token, path, ws)
            else:
                page = await self.get(token, path, ws, max_bytes=max_bytes)
            rows = page["messages"]
            result.extend(m for m in rows if timestamp(m["created_at"]) >= cutoff)
            if not page["has_more"] or not rows or min(timestamp(m["created_at"]) for m in rows) < cutoff:
                break
            cursor = page["next_cursor"]
            query.update(before_created_at=cursor["created_at"], before_id=uid(cursor["id"]))
        return result

    async def issue_comments(self, token, ws, issue):
        # Keep this call on the v0.14.0-compatible unparameterized endpoint.
        return await asyncio.wait_for(
            self.get(token, f"/api/issues/{uid(issue)}/comments", ws, max_bytes=PREVIEW_RESPONSE_LIMIT),
            PREVIEW_TIMEOUT,
        )


class Store:
    def __init__(self, path, key):
        self.db = sqlite3.connect(path)
        self.db.row_factory = sqlite3.Row
        self.cipher = AESGCM(key)
        self.db.executescript("""
          PRAGMA journal_mode=WAL;
          PRAGMA secure_delete=ON;
          CREATE TABLE IF NOT EXISTS account(user TEXT PRIMARY KEY, credential BLOB NOT NULL, expires REAL NOT NULL);
          CREATE TABLE IF NOT EXISTS device(installation TEXT PRIMARY KEY, secret TEXT NOT NULL,
            generation INTEGER NOT NULL, binding TEXT, user TEXT, payload BLOB, active INTEGER NOT NULL, token_hash TEXT UNIQUE);
          CREATE TABLE IF NOT EXISTS baseline(user TEXT, workspace TEXT, cutoff REAL NOT NULL,
            PRIMARY KEY(user, workspace));
          CREATE TABLE IF NOT EXISTS baseline_event(user TEXT, workspace TEXT, event TEXT, live INTEGER, expires REAL,
            PRIMARY KEY(user, workspace, event));
          CREATE TABLE IF NOT EXISTS seen(user TEXT, workspace TEXT, event TEXT, expires REAL,
            PRIMARY KEY(user, workspace, event));
          CREATE TABLE IF NOT EXISTS delivery(id TEXT PRIMARY KEY, user TEXT, installation TEXT,
            binding TEXT, generation INTEGER, target BLOB, expires REAL, due REAL,
            attempts INTEGER DEFAULT 0, state TEXT DEFAULT 'pending');
        """)

    def seal(self, value, scope):
        nonce = os.urandom(12)
        return nonce + self.cipher.encrypt(nonce, json.dumps(value).encode(), scope.encode())

    def open(self, value, scope):
        return json.loads(self.cipher.decrypt(value[:12], value[12:], scope.encode()))

    def accounts(self):
        return {r["user"]: self.open(r["credential"], r["user"]) for r in self.db.execute("SELECT * FROM account WHERE expires>?", (time.time(),))}

    def authorize(self, user, token):
        now = time.time()
        with self.db:
            bound = self.db.execute(
                "SELECT expires FROM account WHERE user=? AND expires>? "
                "AND EXISTS(SELECT 1 FROM device WHERE user=? AND active=1)", (user, now, user),
            ).fetchone()
            # Rotating credentials must not shorten another installation's lease.
            expires = bound["expires"] if bound else now + 300
            self.db.execute("INSERT OR REPLACE INTO account VALUES(?, ?, ?)", (user, self.seal(token, user), expires))

    def forget(self, user):
        with self.db:
            self.db.execute("DELETE FROM account WHERE user=?", (user,))
            self.db.execute("DELETE FROM delivery WHERE user=?", (user,))
            self.db.execute("DELETE FROM baseline WHERE user=?", (user,))
            self.db.execute("DELETE FROM baseline_event WHERE user=?", (user,))
            self.db.execute("DELETE FROM seen WHERE user=?", (user,))
            self.db.execute("UPDATE device SET active=0,payload=NULL,token_hash=NULL WHERE user=?", (user,))

    @staticmethod
    def secret(value):
        if not isinstance(value, str) or not re.fullmatch(r"[a-f0-9]{64}", value):
            raise ValueError("invalid device capability")
        return hashlib.sha256(value.encode()).hexdigest()

    def ticket(self, config):
        value = str(int(time.time())) + "." + str(uuid.uuid4())
        return value + "." + hmac.new(config.key, ("revoke:" + config.backend_id + ":" + value).encode(), hashlib.sha256).hexdigest()

    def check_ticket(self, ticket, config):
        parts = ticket.split(".")
        if len(parts) != 3 or not 0 <= time.time() - int(parts[0]) <= 3600:
            raise web.HTTPForbidden()
        value = ".".join(parts[:2])
        expected = hmac.new(config.key, ("revoke:" + config.backend_id + ":" + value).encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(expected, parts[2]):
            raise web.HTTPForbidden()

    def bind(self, user, data, config):
        installation, binding = uid(data["installation_id"]), uid(data["binding_id"])
        secret = self.secret(data["secret"])
        generation = data["generation"]
        if type(generation) is not int or not 0 < generation < 2**53:
            raise ValueError("invalid generation")
        if any(data[k] != getattr(config, k) for k in ("backend_id", "project_id", "package_name")):
            raise ValueError("configuration mismatch")
        if not isinstance(data["token"], str) or not 20 <= len(data["token"]) <= 4096:
            raise ValueError("invalid FCM token")
        with self.db:
            old = self.db.execute("SELECT * FROM device WHERE installation=?", (installation,)).fetchone()
            if old and (not hmac.compare_digest(old["secret"], secret) or generation < old["generation"] or
                        (generation == old["generation"] and (not old["active"] or old["user"] != user or old["binding"] != binding))):
                raise web.HTTPConflict()
            if old and (generation != old["generation"] or user != old["user"]):
                self.db.execute("DELETE FROM delivery WHERE installation=?", (installation,))
            token_hash = hashlib.sha256(data["token"].encode()).hexdigest()
            owner = self.db.execute("SELECT installation FROM device WHERE token_hash=?", (token_hash,)).fetchone()
            if owner and owner[0] != installation:
                raise web.HTTPConflict()
            self.db.execute("INSERT OR REPLACE INTO device VALUES(?,?,?,?,?,?,1,?)",
                            (installation, secret, generation, binding, user, self.seal(data["token"], installation), token_hash))
            self.db.execute("UPDATE account SET expires=? WHERE user=?", (time.time() + 30 * 86400, user))
            if old and old["user"] != user:
                self.forget_if_unused(old["user"])

    def forget_if_unused(self, user):
        if user and not self.db.execute("SELECT 1 FROM device WHERE user=? AND active=1", (user,)).fetchone():
            self.forget(user)

    def revoke(self, data, config):
        installation = uid(data["installation_id"])
        secret = self.secret(data["secret"])
        generation = data["generation"]
        if type(generation) is not int or not 0 < generation < 2**53:
            raise ValueError("invalid generation")
        with self.db:
            old = self.db.execute("SELECT * FROM device WHERE installation=?", (installation,)).fetchone()
            if not old:
                self.check_ticket(data.get("revocation_ticket", ""), config)
            if old and not hmac.compare_digest(old["secret"], secret):
                raise web.HTTPForbidden()
            if old and generation <= old["generation"]:
                raise web.HTTPConflict()
            # Persist a tombstone even when revoke beats the first registration.
            self.db.execute("INSERT OR REPLACE INTO device VALUES(?,?,?,NULL,NULL,NULL,0,NULL)", (installation, secret, generation))
            self.db.execute("DELETE FROM delivery WHERE installation=?", (installation,))
            if old:
                self.forget_if_unused(old["user"])

    def cutoff(self, user, ws, now):
        with self.db:
            self.db.execute("INSERT OR IGNORE INTO baseline VALUES(?,?,?)", (user, ws, now))
        return self.db.execute("SELECT cutoff FROM baseline WHERE user=? AND workspace=?", (user, ws)).fetchone()[0]

    def snapshot_ready(self, user, ws, now, ttl):
        row = self.db.execute("SELECT cutoff FROM baseline WHERE user=? AND workspace=?", (user, ws)).fetchone()
        return bool(row and (math.floor(row[0]) + 1 <= now - ttl or self.db.execute(
            "SELECT 1 FROM baseline_event WHERE user=? AND workspace=? AND event=''", (user, ws),
        ).fetchone()))

    def snapshot(self, user, ws, events, expires):
        # Empty event is the completion marker; do not commit a partial REST snapshot.
        with self.db:
            self.db.executemany("INSERT OR IGNORE INTO baseline_event VALUES(?,?,?,0,?)",
                                ((user, ws, event, expires) for event in ["", *events]))

    def observe(self, user, ws, event, expires):
        # An authenticated live identity wins over an ambiguous whole-second snapshot.
        with self.db:
            self.db.execute("INSERT INTO baseline_event VALUES(?,?,?,1,?) ON CONFLICT(user,workspace,event) "
                            "DO UPDATE SET live=1,expires=excluded.expires", (user, ws, event, expires))

    def observed(self, user, ws, now):
        return {row[0] for row in self.db.execute(
            "SELECT event FROM baseline_event b WHERE user=? AND workspace=? AND live=1 AND expires>? "
            "AND NOT EXISTS(SELECT 1 FROM seen s WHERE s.user=b.user AND s.workspace=b.workspace AND s.event=b.event)",
            (user, ws, now),
        )}

    def enqueue(self, user, target, event, created, config, now):
        if created < now - config.ttl or created > now + 60:
            return
        ws = uid(target["workspace_id"])
        with self.db:
            if self.db.execute("SELECT 1 FROM baseline_event WHERE user=? AND workspace=? AND event=? AND live=0",
                               (user, ws, event)).fetchone():
                return
            inserted = self.db.execute("INSERT OR IGNORE INTO seen VALUES(?,?,?,?)", (user, ws, event, now + config.ttl)).rowcount
            if not inserted:
                return
            for device in self.db.execute("SELECT * FROM device WHERE user=? AND active=1", (user,)).fetchall():
                delivery = str(uuid.uuid4())
                self.db.execute("INSERT INTO delivery(id,user,installation,binding,generation,target,expires,due) VALUES(?,?,?,?,?,?,?,?)",
                                (delivery, user, device["installation"], device["binding"], device["generation"],
                                 self.seal(target, delivery), min(now + config.ttl, created + config.ttl), now))

    def cleanup(self, now):
        with self.db:
            for row in self.db.execute("SELECT user FROM account WHERE expires<=?", (now,)).fetchall():
                self.forget(row["user"])
            self.db.execute("DELETE FROM delivery WHERE expires<=?", (now,))
            self.db.execute("DELETE FROM seen WHERE expires<=?", (now,))
            self.db.execute("DELETE FROM baseline_event WHERE expires<=?", (now,))


class FCM:
    def __init__(self, project, session, credentials, package):
        self.project, self.session, self.credentials, self.package = project, session, credentials, package
        self.retry_after = 0

    async def send(self, token, data):
        self.retry_after = 0
        if not self.credentials.valid:
            from google.auth.transport.requests import Request
            from google.auth.exceptions import GoogleAuthError
            try:
                await asyncio.to_thread(self.credentials.refresh, Request())
            except GoogleAuthError:
                return "retry"
        ttl = max(0, int(data["expires_at"]) - int(time.time()))
        body = {"message": {"token": token, "data": data,
                            "android": {"priority": "high", "ttl": f"{ttl}s", "restricted_package_name": self.package}}}
        async with self.session.post(f"https://fcm.googleapis.com/v1/projects/{self.project}/messages:send",
                                     headers={"Authorization": "Bearer " + self.credentials.token},
                                     json=body, allow_redirects=False) as res:
            # Never log the FCM response or token. Only UNREGISTERED disables a device.
            try:
                result = await res.json(content_type=None)
            except (ValueError, aiohttp.ContentTypeError):
                result = {}
            error = result.get("error") if isinstance(result, dict) else None
            details = error.get("details", []) if isinstance(error, dict) else []
            codes = [d.get("errorCode") for d in details if isinstance(d, dict)] if isinstance(details, list) else []
            if "UNREGISTERED" in codes:
                return "unregistered"
            if res.status == 200:
                return "sent"
            if res.status == 429 or res.status >= 500 or res.status in (401, 403):
                self.retry_after = 60 if res.status == 429 else 0
                retry = getattr(res, "headers", {}).get("Retry-After", "")
                if retry:
                    try:
                        seconds = int(retry) if retry.isdigit() else parsedate_to_datetime(retry).timestamp() - time.time()
                        self.retry_after = max(self.retry_after, min(3600, seconds))
                    except (ValueError, TypeError, OverflowError):
                        pass
                return "retry"
            return "failed"


class Relay:
    def __init__(self, config, store, upstream, fcm):
        self.config, self.store, self.upstream, self.fcm = config, store, upstream, fcm
        self.locks = {}
        self.ws_tasks = {}
        self.last_tick = time.time()
        self.last_success = 0
        self.failures = 0

    def lock(self, user):
        return self.locks.setdefault(user, asyncio.Lock())

    @staticmethod
    def _comment_id(row):
        details = row.get("details") if isinstance(row, dict) else None
        candidate = row.get("comment_id") if isinstance(row, dict) else None
        if not candidate and isinstance(details, dict):
            candidate = details.get("comment_id")
        if not isinstance(candidate, str):
            return None
        try:
            return uid(candidate)
        except (ValueError, TypeError):
            return None

    @staticmethod
    def _valid_comment(row, issue_id):
        if not isinstance(row, dict) or row.get("issue_id") not in (None, issue_id):
            return False
        if row.get("deleted_at"):
            return False
        return isinstance(row.get("content"), str) and bool(row["content"].strip())

    @staticmethod
    def _comment_sort_key(row):
        try:
            created = timestamp(row["created_at"])
        except (KeyError, TypeError, ValueError):
            created = float("-inf")
        return created, str(row.get("id", ""))

    async def _issue_comment_summary(self, token, target):
        try:
            rows = await self.upstream.issue_comments(token, target["workspace_id"], target["issue_id"])
            if not isinstance(rows, list):
                return None
            valid = [row for row in rows if self._valid_comment(row, target["issue_id"])]
            preferred_id = target.get("comment_id")
            ordered = sorted(valid, key=self._comment_sort_key, reverse=True)
            if preferred_id:
                ordered = [row for row in ordered if row.get("id") == preferred_id] + [
                    row for row in ordered if row.get("id") != preferred_id
                ]
            for row in ordered:
                summary = clean_preview_summary(row["content"])
                if summary:
                    return summary
        except (aiohttp.ClientError, asyncio.TimeoutError, UpstreamError, ValueError, KeyError, TypeError, json.JSONDecodeError):
            pass
        return None

    @staticmethod
    def _valid_chat_message(row):
        return (
            isinstance(row, dict)
            and row.get("role") == "assistant"
            and row.get("message_kind") == "message"
            and not row.get("failure_reason")
            and row.get("task_id")
            and isinstance(row.get("content"), str)
            and bool(row["content"].strip())
        )

    async def _chat_message_summary(self, token, target):
        try:
            rows = await asyncio.wait_for(
                self.upstream.messages(
                    token,
                    target["workspace_id"],
                    target["chat_session_id"],
                    time.time() - self.config.ttl,
                    max_bytes=PREVIEW_RESPONSE_LIMIT,
                ),
                PREVIEW_TIMEOUT,
            )
            valid = [row for row in rows if self._valid_chat_message(row)]
            preferred_id = target.get("message_id")
            ordered = sorted(valid, key=self._comment_sort_key, reverse=True)
            if preferred_id:
                ordered = [row for row in ordered if row.get("id") == preferred_id] + [
                    row for row in ordered if row.get("id") != preferred_id
                ]
            for row in ordered:
                summary = clean_preview_summary(row["content"])
                if summary:
                    return summary
        except (aiohttp.ClientError, asyncio.TimeoutError, UpstreamError, ValueError, KeyError, TypeError, json.JSONDecodeError):
            pass
        return None

    async def eligible(self, token, user, target, check_state=True):
        ws = uid(target["workspace_id"])
        prefs = (await self.upstream.get(token, "/api/notification-preferences", ws))["preferences"]
        if check_state and prefs.get("system_notifications") == "muted":
            return False
        if target["kind"] == "issue":
            issue = await self.upstream.get(token, "/api/issues/" + uid(target["issue_id"]), ws)
            if uid(issue["workspace_id"]) != ws:
                return False
            if check_state:
                rows = await self.upstream.get(token, "/api/inbox/", ws)
                row = next((r for r in rows if r["id"] == target["inbox_id"]), None)
                return bool(row and row["recipient_type"] == "member" and row["recipient_id"] == user and
                            row["issue_id"] == target["issue_id"] and not row["read"] and not row["archived"] and
                            (not row.get("snoozed_until") or timestamp(row["snoozed_until"]) <= time.time()))
            return True
        if target["kind"] != "chat":
            return False
        session = await self.upstream.get(token, "/api/chat/sessions/" + uid(target["chat_session_id"]), ws)
        if session["creator_id"] != user or session["workspace_id"] != ws:
            return False
        if not check_state:
            return True
        if prefs.get("chat_replies") == "muted" or session["status"] != "active" or session.get("channel_source"):
            return False
        # The detail endpoint gates access but only the list populates unread projections.
        sessions = await self.upstream.get(token, "/api/chat/sessions", ws)
        current = next((s for s in sessions if s["id"] == target["chat_session_id"]), None)
        return bool(current and current["creator_id"] == user and current["workspace_id"] == ws and
                    current["status"] == "active" and current["has_unread"] and not current.get("channel_source"))

    @staticmethod
    def _task_exception(task):
        if task.cancelled():
            return asyncio.CancelledError()
        return task.exception()

    async def preview(self, token, user, target):
        """Return display-only data after checking the current upstream state."""
        ws = uid(target["workspace_id"])
        kind = target.get("kind")
        if kind == "issue":
            issue_id = uid(target["issue_id"])
            prefs_task = asyncio.create_task(self.upstream.get(token, "/api/notification-preferences", ws))
            issue_task = asyncio.create_task(self.upstream.get(token, "/api/issues/" + issue_id, ws))
            rows_task = asyncio.create_task(self.upstream.get(token, "/api/inbox/", ws))
            comment_task = asyncio.create_task(self._issue_comment_summary(token, target))
            tasks = (prefs_task, issue_task, rows_task, comment_task)
            pending = set(tasks)
            try:
                while pending:
                    _, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
                    if prefs_task.done():
                        exc = self._task_exception(prefs_task)
                        if exc is not None:
                            raise exc
                        if prefs_task.result()["preferences"].get("system_notifications") == "muted":
                            return {"suppressed": True}
                    if issue_task.done():
                        exc = self._task_exception(issue_task)
                        if exc is not None:
                            if (isinstance(exc, UpstreamError) and exc.status in (401, 403, 404)) or prefs_task.done():
                                raise exc
                        elif uid(issue_task.result()["workspace_id"]) != ws:
                            return {"suppressed": True}
                    if rows_task.done():
                        exc = self._task_exception(rows_task)
                        if exc is not None:
                            if (isinstance(exc, UpstreamError) and exc.status in (401, 403, 404)) or (
                                prefs_task.done() and issue_task.done()
                            ):
                                raise exc
                        else:
                            row = next((r for r in rows_task.result() if r["id"] == target["inbox_id"]), None)
                            if (
                                not row
                                or row["recipient_type"] != "member"
                                or row["recipient_id"] != user
                                or row["issue_id"] != issue_id
                                or row["read"]
                                or row["archived"]
                                or (row.get("snoozed_until") and timestamp(row["snoozed_until"]) > time.time())
                            ):
                                return {"suppressed": True}
                    if comment_task.done():
                        exc = self._task_exception(comment_task)
                        if exc is not None:
                            raise exc
                issue_res = issue_task.result()
                comment_res = comment_task.result()
            finally:
                for task in tasks:
                    if not task.done():
                        task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)

            status = clean_preview_text(issue_res.get("status"), 64) or "unknown"
            status_name = clean_preview_text(issue_res.get("status_name"), 100)
            title = clean_preview_text(issue_res.get("title"), 240) or "Task update"
            result = {"kind": "issue", "status": status, "title": title}
            if status_name:
                result["status_name"] = status_name
            if comment_res:
                result["comment_summary"] = comment_res
            return result

        if kind != "chat":
            return {"suppressed": True}

        chat_id = uid(target["chat_session_id"])
        prefs_task = asyncio.create_task(self.upstream.get(token, "/api/notification-preferences", ws))
        session_task = asyncio.create_task(self.upstream.get(token, "/api/chat/sessions/" + chat_id, ws))
        sessions_task = asyncio.create_task(self.upstream.get(token, "/api/chat/sessions", ws))
        message_task = asyncio.create_task(self._chat_message_summary(token, target))
        tasks = (prefs_task, session_task, sessions_task, message_task)
        pending = set(tasks)
        try:
            while pending:
                _, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
                if prefs_task.done():
                    exc = self._task_exception(prefs_task)
                    if exc is not None:
                        raise exc
                    prefs = prefs_task.result()["preferences"]
                    if prefs.get("system_notifications") == "muted" or prefs.get("chat_replies") == "muted":
                        return {"suppressed": True}
                if session_task.done():
                    exc = self._task_exception(session_task)
                    if exc is not None:
                        if (isinstance(exc, UpstreamError) and exc.status in (401, 403, 404)) or prefs_task.done():
                            raise exc
                    else:
                        session_res = session_task.result()
                        if (
                            session_res["creator_id"] != user
                            or session_res["workspace_id"] != ws
                            or session_res["status"] != "active"
                            or session_res.get("channel_source")
                        ):
                            return {"suppressed": True}
                if sessions_task.done():
                    exc = self._task_exception(sessions_task)
                    if exc is not None:
                        if (isinstance(exc, UpstreamError) and exc.status in (401, 403, 404)) or (
                            prefs_task.done() and session_task.done()
                        ):
                            raise exc
                    else:
                        current = next((s for s in sessions_task.result() if s["id"] == chat_id), None)
                        if (
                            not current
                            or current["creator_id"] != user
                            or current["workspace_id"] != ws
                            or current["status"] != "active"
                            or not current["has_unread"]
                            or current.get("channel_source")
                        ):
                            return {"suppressed": True}
                if message_task.done():
                    exc = self._task_exception(message_task)
                    if exc is not None:
                        raise exc
            session_res = session_task.result()
            message_res = message_task.result()
        finally:
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

        result = {"kind": "chat", "title": clean_preview_text(session_res.get("title"), 240)}
        if message_res:
            result["comment_summary"] = message_res
        return result

    async def scan(self, user, token):
        return await self._scan(user, token, initialize=True)

    async def _scan(self, user, token, initialize):
        async with self.lock(user):
            workspaces = await self.upstream.get(token, "/api/workspaces")
            active = set()
            for workspace in workspaces:
                ws = uid(workspace["id"])
                active.add(ws)
                try:
                    # First snapshots need an authenticated socket to observe concurrent events.
                    if initialize or self.store.snapshot_ready(user, ws, time.time(), self.config.ttl):
                        await self.scan_workspace(user, token, workspace)
                except UpstreamError as e:
                    if e.status not in (403, 404):
                        raise
            return active

    async def scan_workspace(self, user, token, workspace):
        ws = uid(workspace["id"])
        now = time.time()
        baseline = self.store.cutoff(user, ws, now)
        initial = not self.store.snapshot_ready(user, ws, now, self.config.ttl)
        boundary_end = math.floor(baseline) + 1
        cutoff = max(math.floor(baseline), now - self.config.ttl)
        live = self.store.observed(user, ws, now)
        chat_cutoff = now - self.config.ttl if any(event.startswith("chat:") for event in live) else cutoff
        history, candidates = [], []
        rows = await self.upstream.get(token, "/api/inbox/", ws)
        for row in rows:
            if row["recipient_type"] != "member" or row["recipient_id"] != user or not row.get("issue_id"):
                continue
            created, event = timestamp(row["created_at"]), "inbox:" + uid(row["id"])
            if created < cutoff and event not in live:
                continue
            if initial and created < boundary_end:
                history.append(event)
            if row["read"] or row["archived"]:
                continue
            target = {"kind": "issue", "workspace_id": ws, "workspace": workspace["slug"],
                      "issue_id": uid(row["issue_id"]), "inbox_id": row["id"],
                      "comment_id": self._comment_id(row)}
            candidates.append((target, event, created))
        if not initial:
            for target, event, created in candidates:
                self.store.enqueue(user, target, event, created, self.config, now)
            candidates.clear()
        sessions = await self.upstream.get(token, "/api/chat/sessions", ws)
        for session in sessions:
            if (session["creator_id"] != user or session["workspace_id"] != ws or session["status"] != "active" or
                    session.get("channel_source") or (not initial and not session["has_unread"])):
                continue
            if not session.get("last_message") or timestamp(session["last_message"]["created_at"]) < chat_cutoff:
                continue
            messages = await self.upstream.messages(token, ws, session["id"], chat_cutoff)
            for msg in messages:
                created, event = timestamp(msg["created_at"]), "chat:" + uid(msg["id"])
                if created < cutoff and event not in live:
                    continue
                if initial and created < boundary_end:
                    history.append(event)
                if (not session["has_unread"] or msg["role"] != "assistant" or msg.get("message_kind") != "message" or
                        msg.get("failure_reason") or not msg.get("task_id") or not msg.get("content", "").strip()):
                    continue
                target = {"kind": "chat", "workspace_id": ws, "workspace": workspace["slug"],
                          "chat_session_id": uid(session["id"]), "message_id": msg["id"]}
                candidates.append((target, event, created))
        if initial:
            self.store.snapshot(user, ws, history, boundary_end + self.config.ttl)
        for target, event, created in candidates:
            self.store.enqueue(user, target, event, created, self.config, now)

    async def event(self, user, token, event):
        try:
            payload = event["payload"]
            if event["type"] == "inbox:new":
                item = payload["item"]
                if item["recipient_type"] != "member" or item["recipient_id"] != user:
                    return
                ws, source = uid(item["workspace_id"]), "inbox:" + uid(item["id"])
            elif event["type"] == "chat:reply_notification":
                ws, source = uid(payload["workspace_id"]), "chat:" + uid(payload["message_id"])
            else:
                return
            async with self.lock(user):
                self.store.observe(user, ws, source, time.time() + self.config.ttl)
        except (KeyError, ValueError, TypeError):
            pass
        # REST remains authoritative; no event body or event-supplied target is retained.
        await self.scan(user, token)

    async def socket(self, user, token, workspace):
        delay = 1
        while self.store.accounts().get(user) == token:
            try:
                url = self.config.upstream.replace("https://", "wss://", 1).replace("http://", "ws://", 1)
                async with self.upstream.session.ws_connect(url + "/ws?" + urlencode({"workspace_id": workspace}),
                                                            heartbeat=25, max_msg_size=1024 * 1024) as ws:
                    # Never send the first-frame credential to a redirected origin.
                    expected = urlsplit(url)
                    actual = urlsplit(str(ws._response.url))
                    if (actual.scheme, actual.netloc) != (expected.scheme, expected.netloc):
                        raise ValueError("redirected WebSocket denied")
                    await ws.send_json({"type": "auth", "payload": {"token": token}})
                    ack = await ws.receive_json(timeout=10)
                    if ack.get("type") != "auth_ack":
                        raise ValueError("missing auth_ack")
                    await self.scan(user, token)
                    delay = 1
                    async for frame in ws:
                        if frame.type != aiohttp.WSMsgType.TEXT:
                            break
                        event = json.loads(frame.data)
                        if event.get("type") in ("inbox:new", "chat:reply_notification"):
                            await self.event(user, token, event)
                        elif event.get("type") == "ping":
                            await ws.send_json({"type": "pong"})
            except (aiohttp.ClientError, UpstreamError, ValueError, KeyError, asyncio.TimeoutError):
                self.failures += 1
            await asyncio.sleep(delay + random.random())
            delay = min(delay * 2, 60)

    async def send_pending(self):
        now = time.time()
        self.store.cleanup(now)
        rows = self.store.db.execute("SELECT * FROM delivery WHERE state='pending' AND due<=? ORDER BY due LIMIT 100", (now,)).fetchall()
        for row in rows:
            async with self.lock(row["user"]):
                device = self.store.db.execute("SELECT * FROM device WHERE installation=?", (row["installation"],)).fetchone()
                token = self.store.accounts().get(row["user"])
                if not token or not device or not device["active"] or device["user"] != row["user"] or device["binding"] != row["binding"] or device["generation"] != row["generation"]:
                    self.store.db.execute("DELETE FROM delivery WHERE id=?", (row["id"],))
                    self.store.db.commit()
                    continue
                result = "retry"
                try:
                    if await self.upstream.identity(token) != row["user"]:
                        self.store.forget(row["user"])
                        continue
                    target = self.store.open(row["target"], row["id"])
                    if not await self.eligible(token, row["user"], target):
                        result = "suppressed"
                    elif time.time() < row["expires"]:
                        data = {"v": "1", "delivery_id": row["id"], "binding_id": row["binding"],
                                "backend_id": self.config.backend_id, "generation": str(row["generation"]),
                                "expires_at": str(int(row["expires"]))}
                        result = await self.fcm.send(self.store.open(device["payload"], device["installation"]), data)
                except UpstreamError as e:
                    if e.status == 401:
                        self.store.forget(row["user"])
                        continue
                    if e.status in (403, 404):
                        result = "suppressed"
                except (aiohttp.ClientError, ValueError, KeyError, asyncio.TimeoutError):
                    self.failures += 1
                attempts = row["attempts"] + 1
                state = "failed" if result == "retry" and attempts >= 6 else ("pending" if result == "retry" else result)
                with self.store.db:
                    self.store.db.execute("UPDATE delivery SET state=?,attempts=?,due=? WHERE id=?",
                                          (state, attempts, time.time() + max(min(300, 5 * 2**attempts), getattr(self.fcm, "retry_after", 0)) + random.random(), row["id"]))
                    if result == "unregistered":
                        self.store.db.execute("UPDATE device SET active=0,payload=NULL,token_hash=NULL WHERE installation=?", (row["installation"],))
                        self.store.forget_if_unused(row["user"])

    async def run(self):
        next_scan = 0
        while True:
            self.last_tick = time.time()
            if time.time() >= next_scan:
                wanted = {}
                for user, token in self.store.accounts().items():
                    try:
                        if await self.upstream.identity(token) != user:
                            self.store.forget(user)
                            continue
                        for ws in await self._scan(user, token, initialize=False):
                            wanted[(user, ws, hashlib.sha256(token.encode()).hexdigest())] = token
                        self.last_success = time.time()
                    except UpstreamError as e:
                        self.failures += 1
                        if e.status == 401:
                            self.store.forget(user)
                    except (aiohttp.ClientError, ValueError, KeyError, asyncio.TimeoutError):
                        self.failures += 1
                for key in self.ws_tasks.keys() - wanted.keys():
                    task = self.ws_tasks.pop(key)
                    task.cancel()
                    with suppress(asyncio.CancelledError):
                        await task
                for key, token in wanted.items():
                    if key not in self.ws_tasks or self.ws_tasks[key].done():
                        self.ws_tasks[key] = asyncio.create_task(self.socket(key[0], token, key[1]))
                next_scan = time.time() + self.config.poll
            await self.send_pending()
            await asyncio.sleep(1)

    async def close(self):
        for task in self.ws_tasks.values():
            task.cancel()
        await asyncio.gather(*self.ws_tasks.values(), return_exceptions=True)


def application(relay, start_worker=True):
    @web.middleware
    async def errors(request, handler):
        try:
            response = await handler(request)
            response.headers["Cache-Control"] = "no-store"
            return response
        except (ValueError, KeyError, TypeError):
            raise web.HTTPBadRequest(text="Invalid request") from None
        except UpstreamError as e:
            if e.status in (401, 403):
                raise web.HTTPUnauthorized(text="Upstream authorization required") from None
            raise web.HTTPServiceUnavailable(text="Upstream unavailable") from None
        except (aiohttp.ClientError, asyncio.TimeoutError):
            raise web.HTTPServiceUnavailable(text="Upstream unavailable") from None

    app = web.Application(client_max_size=16 * 1024, middlewares=[errors])

    async def user(request):
        auth = request.headers.get("Authorization", "")
        if not auth.startswith("Bearer ") or len(auth) > 8192:
            raise web.HTTPUnauthorized()
        return await relay.upstream.identity(auth[7:]), auth[7:]

    async def health(request):
        relay.store.db.execute("SELECT 1").fetchone()
        healthy = time.time() - relay.last_tick < 120
        return web.json_response({"ok": healthy, "last_upstream_success": relay.last_success,
                                  "failures": relay.failures,
                                  "pending": relay.store.db.execute("SELECT count(*) FROM delivery WHERE state='pending'").fetchone()[0]}, status=200 if healthy else 503)

    async def authorize(request):
        owner, _ = await user(request)
        data = await request.json()
        credential = data["credential"]
        if not isinstance(credential, str) or not credential.startswith("mul_") or len(credential) > 4096:
            raise ValueError("a personal user PAT is required")
        if await relay.upstream.identity(credential) != owner:
            raise web.HTTPForbidden()
        async with relay.lock(owner):
            relay.store.authorize(owner, credential)
        return web.Response(status=204)

    async def config(request):
        owner, _ = await user(request)
        enabled = owner in relay.store.accounts()
        return web.json_response({"enabled": enabled, "revocation_ticket": relay.store.ticket(relay.config),
                                  "config": {"project_id": relay.config.project_id, "backend_id": relay.config.backend_id,
                                             "package_name": relay.config.package_name}})

    async def register(request):
        owner, _ = await user(request)
        data = await request.json()
        async with relay.lock(owner):
            if owner not in relay.store.accounts():
                raise web.HTTPForbidden(text="Authorize a personal PAT first")
            relay.store.bind(owner, data, relay.config)
        return web.Response(status=204)

    async def revoke(request):
        data = await request.json()
        # Serialize with all sends so an acknowledged revoke has no later dispatch.
        old = relay.store.db.execute("SELECT user FROM device WHERE installation=?", (uid(data["installation_id"]),)).fetchone()
        async with relay.lock(old[0] if old and old[0] else "revoke"):
            relay.store.revoke(data, relay.config)
        return web.Response(status=204)

    async def resolve(request):
        owner, token = await user(request)
        data = await request.json()
        async with relay.lock(owner):
            row = relay.store.db.execute("SELECT * FROM delivery WHERE id=? AND user=?", (uid(data["delivery_id"]), owner)).fetchone()
            if not row or row["expires"] <= time.time() or row["state"] != "sent":
                raise web.HTTPNotFound()
            device = relay.store.db.execute("SELECT * FROM device WHERE installation=? AND active=1", (uid(data["installation_id"]),)).fetchone()
            if (not device or device["user"] != owner or device["installation"] != row["installation"] or
                    device["binding"] != row["binding"] or data["binding_id"] != row["binding"] or
                    data["generation"] != row["generation"] or device["generation"] != row["generation"] or
                    not hmac.compare_digest(device["secret"], relay.store.secret(data["secret"]))):
                raise web.HTTPNotFound()
            target = relay.store.open(row["target"], row["id"])
            if not await relay.eligible(token, owner, target, check_state=False):
                raise web.HTTPNotFound()
            return web.json_response(target)

    async def preview(request):
        data = await request.json()
        delivery_id = uid(data["delivery_id"])
        installation_id = uid(data["installation_id"])
        binding_id = uid(data["binding_id"])
        generation = data["generation"]
        if type(generation) is not int or not 0 < generation < 2**53:
            raise ValueError("invalid generation")
        secret = relay.store.secret(data["secret"])
        row = relay.store.db.execute("SELECT * FROM delivery WHERE id=?", (delivery_id,)).fetchone()
        if not row or row["expires"] <= time.time() or row["state"] != "sent":
            raise web.HTTPNotFound()
        owner = row["user"]
        async with relay.lock(owner):
            row = relay.store.db.execute("SELECT * FROM delivery WHERE id=?", (delivery_id,)).fetchone()
            device = relay.store.db.execute("SELECT * FROM device WHERE installation=? AND active=1",
                                             (installation_id,)).fetchone()
            if (not row or row["expires"] <= time.time() or row["state"] != "sent" or
                    not device or device["user"] != owner or device["installation"] != row["installation"] or
                    device["binding"] != row["binding"] or binding_id != row["binding"] or
                    generation != row["generation"] or device["generation"] != row["generation"] or
                    not hmac.compare_digest(device["secret"], secret)):
                raise web.HTTPNotFound()
            token = relay.store.accounts().get(owner)
            if not token:
                return web.json_response({"suppressed": True})
            try:
                if await relay.upstream.identity(token) != owner:
                    relay.store.forget(owner)
                    return web.json_response({"suppressed": True})
                target = relay.store.open(row["target"], row["id"])
                return web.json_response(await relay.preview(token, owner, target))
            except UpstreamError as error:
                if error.status == 401:
                    relay.store.forget(owner)
                    return web.json_response({"suppressed": True})
                if error.status in (403, 404):
                    return web.json_response({"suppressed": True})
                raise

    app.add_routes([web.get("/healthz", health), web.post("/v1/authorize", authorize),
                    web.get("/v1/config", config), web.put("/v1/registration", register),
                    web.post("/v1/revoke", revoke), web.post("/v1/resolve", resolve),
                    web.post("/v1/preview", preview)])

    async def worker_context(app):
        worker = asyncio.create_task(relay.run())
        yield
        worker.cancel()
        with suppress(asyncio.CancelledError):
            await worker
        await relay.close()

    if start_worker:
        app.cleanup_ctx.append(worker_context)
    return app


async def main_app():
    import google.auth
    config = Config.env()
    import fcntl
    os.umask(0o077)
    # SQLite is durable, but this worker intentionally has no multi-replica lease protocol.
    lock_file = open(config.database + ".lock", "a")
    fcntl.flock(lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
    store = Store(config.database, config.key)
    trace = aiohttp.TraceConfig()

    async def reject_redirect(session, context, params):
        raise UpstreamError(502)
    trace.on_request_redirect.append(reject_redirect)
    upstream_session = aiohttp.ClientSession(trace_configs=[trace], connector=aiohttp.TCPConnector(resolver=PublicResolver(config.allow_private)),
                                             timeout=aiohttp.ClientTimeout(total=20))
    fcm_session = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=20))
    credentials, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/firebase.messaging"])
    relay = Relay(config, store, Upstream(config, upstream_session), FCM(config.project_id, fcm_session, credentials, config.package_name))
    app = application(relay)

    async def cleanup(app):
        await upstream_session.close()
        await fcm_session.close()
        store.db.close()
        lock_file.close()
    app.on_cleanup.append(cleanup)
    return app


if __name__ == "__main__":
    # TLS and rate limiting belong to the trusted reverse proxy. No access log contains IDs/credentials.
    web.run_app(main_app(), host="0.0.0.0", port=8080, access_log=None, print=None)
