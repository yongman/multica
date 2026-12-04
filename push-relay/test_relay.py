import asyncio
import json
import os
import tempfile
import time
import unittest
import uuid
from datetime import datetime, timezone
from unittest.mock import AsyncMock, patch

import aiohttp
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer
from cryptography.exceptions import InvalidTag

from relay import (
    Config,
    FCM,
    PublicResolver,
    Relay,
    Store,
    Upstream,
    UpstreamError,
    application,
    clean_preview_summary,
    origin,
    timestamp,
)


def new_id():
    return str(uuid.uuid4())


def date(offset=0):
    return datetime.fromtimestamp(time.time() + offset, timezone.utc).isoformat()


class RelayIntegration(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.user, self.other, self.ws, self.ws2, self.issue, self.chat = [new_id() for _ in range(6)]
        self.inbox, self.messages, self.comments, self.sockets = [], [], [], []
        self.prefs = {}
        self.access = True
        self.revoked = False
        self.unread = True
        self.comments_error = None
        self.messages_error = None
        self.issue_status = "in_review"
        self.issue_status_name = ""
        self.issue_title = "Implement task notifications"
        self.chat_title = "Push relay discussion"
        self.requests = []
        self.connected = asyncio.Event()
        self.scanned = asyncio.Event()
        self.page_calls = []
        self.pat = "mul_" + "a" * 40
        self.rotated_pat = "mul_" + "b" * 40
        self.token = "test-human-session"
        upstream_app = web.Application()
        upstream_app.router.add_get("/ws", self.socket)
        upstream_app.router.add_get("/{path:.*}", self.upstream_response)
        self.server = TestServer(upstream_app)
        await self.server.start_server()
        self.temp = tempfile.TemporaryDirectory()
        self.config = Config(str(self.server.make_url("/")).rstrip("/"), new_id(), "test-project", "ai.multica.mobile", os.urandom(32), self.temp.name + "/state.sqlite3", True, poll=1)
        self.store = Store(self.config.database, self.config.key)
        self.session = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=3))
        self.upstream = Upstream(self.config, self.session)
        self.sent = []
        self.send_result = "sent"

        async def send(token, data):
            self.sent.append((token, data))
            return self.send_result
        self.fcm = type("Sender", (), {})()
        self.fcm.send = send
        self.relay = Relay(self.config, self.store, self.upstream, self.fcm)
        self.client = TestClient(TestServer(application(self.relay, start_worker=False)))
        await self.client.start_server()
        self.headers = {"Authorization": "Bearer " + self.token}
        self.registration = {"installation_id": new_id(), "secret": "ab" * 32, "generation": 2,
                             "binding_id": new_id(), "token": "test-fcm-token-abcdefghijklmnopqrstuvwxyz",
                             "project_id": self.config.project_id, "package_name": self.config.package_name,
                             "backend_id": self.config.backend_id}

    async def asyncTearDown(self):
        await self.relay.close()
        await self.client.close()
        await self.session.close()
        await self.server.close()
        self.store.db.close()
        self.temp.cleanup()

    async def socket(self, request):
        socket = web.WebSocketResponse()
        await socket.prepare(request)
        auth = await socket.receive_json()
        self.assertEqual(auth, {"type": "auth", "payload": {"token": self.pat}})
        self.assertIn(request.query["workspace_id"], (self.ws, self.ws2))
        await socket.send_json({"type": "auth_ack"})
        self.sockets.append(socket)
        self.connected.set()
        async for frame in socket:
            if frame.type != aiohttp.WSMsgType.TEXT:
                break
        return socket

    async def upstream_response(self, request):
        self.requests.append((request.path, request.headers.get("X-Workspace-ID")))
        token = request.headers.get("Authorization", "")[7:]
        if token not in (self.pat, self.rotated_pat, self.token, "other") or (self.revoked and token == self.pat):
            raise web.HTTPUnauthorized()
        if request.path == "/api/me":
            return web.json_response({"id": self.other if token == "other" else self.user})
        if request.path == "/api/workspaces":
            self.scanned.set()
            return web.json_response([{"id": self.ws, "slug": "source"}, {"id": self.ws2, "slug": "second"}])
        ws = request.headers.get("X-Workspace-ID")
        if not self.access:
            raise web.HTTPForbidden()
        if request.path == "/api/notification-preferences":
            return web.json_response({"workspace_id": ws, "preferences": self.prefs.get(ws, {})})
        if request.path == "/api/inbox/":
            return web.json_response(self.inbox if ws == self.ws else [])
        if request.path == "/api/issues/" + self.issue:
            return web.json_response({"id": self.issue, "workspace_id": self.ws, "status": self.issue_status,
                                      "status_name": self.issue_status_name, "title": self.issue_title})
        if request.path == "/api/issues/" + self.issue + "/comments":
            if self.comments_error:
                raise web.HTTPServiceUnavailable()
            return web.json_response(self.comments)
        if request.path == "/api/chat/sessions":
            return web.json_response([self.chat_session()] if ws == self.ws and self.messages else [])
        if request.path == "/api/chat/sessions/" + self.chat:
            # GetChatSession does not hydrate the list-only unread/last-message fields.
            return web.json_response(self.chat_session() | {"has_unread": False, "unread_count": 0, "last_message": None})
        if request.path == f"/api/chat/sessions/{self.chat}/messages/page":
            self.page_calls.append(dict(request.query))
            if self.messages_error:
                raise web.HTTPServiceUnavailable()
            return web.json_response({"messages": self.messages, "has_more": False})
        if request.path == "/redirect":
            raise web.HTTPFound("http://127.0.0.1:1/metadata")
        raise web.HTTPNotFound()

    def chat_session(self):
        return {"id": self.chat, "workspace_id": self.ws, "creator_id": self.user,
                "status": "active", "has_unread": self.unread,
                "title": self.chat_title,
                "last_message": {"created_at": self.messages[-1]["created_at"]} if self.messages else None}

    def inbox_row(self, **updates):
        row = {"id": new_id(), "workspace_id": self.ws, "recipient_type": "member", "recipient_id": self.user,
               "issue_id": self.issue, "read": False, "archived": False, "created_at": date(),
               "title": "Private business title", "body": "Sensitive business text", "details": None}
        return row | updates

    def message(self, **updates):
        return {"id": new_id(), "created_at": date(), "role": "assistant", "message_kind": "message",
                "content": "Private assistant text", "task_id": new_id(), "failure_reason": None} | updates

    def comment(self, **updates):
        return {"id": new_id(), "issue_id": self.issue, "created_at": date(),
                "content": "Private comment text", "deleted_at": None} | updates

    async def bind(self):
        response = await self.client.post("/v1/authorize", headers=self.headers, json={"credential": self.pat})
        self.assertEqual(response.status, 204, await response.text())
        response = await self.client.put("/v1/registration", headers=self.headers, json=self.registration)
        self.assertEqual(response.status, 204, await response.text())

    async def baseline(self):
        await self.bind()
        await self.relay.scan(self.user, self.pat)

    async def resolve(self, data=None, headers=None):
        payload = {k: self.registration[k] for k in ("installation_id", "binding_id", "generation", "secret")}
        payload["delivery_id"] = self.sent[-1][1]["delivery_id"]
        return await self.client.post("/v1/resolve", headers=headers or self.headers, json=payload | (data or {}))

    async def preview(self, delivery_id, data=None):
        payload = {k: self.registration[k] for k in ("installation_id", "binding_id", "generation", "secret")}
        payload["delivery_id"] = delivery_id
        return await self.client.post("/v1/preview", json=payload | (data or {}))

    def source_event(self, kind, row):
        if kind == "issue":
            return {"type": "inbox:new", "payload": {"item": row}}
        return {"type": "chat:reply_notification", "payload": {
            "workspace_id": self.ws, "chat_session_id": self.chat, "message_id": row["id"],
        }}

    async def reopen(self):
        await self.relay.close()
        await self.client.close()
        self.store.db.close()
        self.store = Store(self.config.database, self.config.key)
        self.relay = Relay(self.config, self.store, self.upstream, self.fcm)
        self.client = TestClient(TestServer(application(self.relay, start_worker=False)))
        await self.client.start_server()

    async def test_whole_second_snapshot_new_events_reconnect_and_reopen(self):
        second = int(time.time())
        stamp = datetime.fromtimestamp(second, timezone.utc).isoformat(timespec="seconds")
        historic = [self.inbox_row(created_at=stamp), self.message(created_at=stamp)]
        self.inbox.append(historic[0])
        self.messages.append(historic[1])
        with patch("relay.time.time", return_value=second + .25) as clock:
            await self.baseline()
            cutoff = self.store.db.execute("SELECT cutoff FROM baseline WHERE workspace=?", (self.ws,)).fetchone()[0]
            self.assertEqual(cutoff, second + .25)
            self.assertEqual(timestamp(stamp), second)
            await self.relay.send_pending()
            self.assertEqual(self.sent, [])
            fresh = [self.inbox_row(created_at=stamp), self.message(created_at=stamp)]
            self.inbox.append(fresh[0])
            self.messages.append(fresh[1])
            await self.relay.scan(self.user, self.pat)
            await self.relay.scan(self.user, self.pat)
            await self.relay.send_pending()
            self.assertEqual(len(self.sent), 2)
            task = asyncio.create_task(self.relay.socket(self.user, self.pat, self.ws))
            try:
                await asyncio.wait_for(self.connected.wait(), 2)
                for _ in range(2):
                    for kind, row in zip(("issue", "chat"), fresh):
                        self.scanned.clear()
                        await self.sockets[-1].send_json(self.source_event(kind, row))
                        await asyncio.wait_for(self.scanned.wait(), 2)
                        async with self.relay.lock(self.user):
                            pass
                await self.relay.send_pending()
                self.assertEqual(len(self.sent), 2)
                self.connected.clear()
                await self.sockets[-1].close()
                self.inbox.append(self.inbox_row(created_at=stamp))
                self.messages.append(self.message(created_at=stamp))
                await asyncio.wait_for(self.connected.wait(), 4)
                async with self.relay.lock(self.user):
                    pass
                await self.relay.scan(self.user, self.pat)
                await self.relay.send_pending()
                self.assertEqual(len(self.sent), 4)
            finally:
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await task
            clock.return_value = second + 1.25
            later = datetime.fromtimestamp(second + 1, timezone.utc).isoformat(timespec="seconds")
            self.inbox.append(self.inbox_row(created_at=later))
            self.messages.append(self.message(created_at=later))
            await self.relay.scan(self.user, self.pat)
            self.assertEqual(self.store.db.execute("SELECT count(*) FROM delivery WHERE state='pending'").fetchone()[0], 2)
            await self.reopen()
            await self.relay.scan(self.user, self.pat)
            await self.relay.send_pending()
            await self.relay.scan(self.user, self.pat)
            await self.relay.send_pending()
            self.assertEqual(len(self.sent), 6)
            self.assertEqual(self.store.db.execute("SELECT count(*) FROM delivery").fetchone()[0], 6)
            self.assertEqual(len({data["delivery_id"] for _, data in self.sent}), 6)
            sources = []
            for _, data in self.sent:
                req = {k: self.registration[k] for k in ("installation_id", "binding_id", "generation", "secret")}
                response = await self.client.post("/v1/resolve", headers=self.headers, json=req | {"delivery_id": data["delivery_id"]})
                self.assertEqual(response.status, 200)
                target = await response.json()
                source = target["inbox_id"] if target["kind"] == "issue" else target["message_id"]
                self.assertNotIn(source, {row["id"] for row in historic})
                sources.append(source)
            self.assertEqual(len(set(sources)), 6)

    async def test_live_events_during_initial_snapshot_override_only_their_identities(self):
        second = int(time.time())
        stamp = datetime.fromtimestamp(second, timezone.utc).isoformat(timespec="seconds")
        self.inbox.append(self.inbox_row(created_at=stamp))
        self.messages.append(self.message(created_at=stamp))
        fresh = [self.inbox_row(created_at=stamp), self.message(created_at=stamp)]
        original_get = self.upstream.get
        injected, scans_done, captured = False, asyncio.Event(), asyncio.Event()
        scans = 0
        original_scan = self.relay.scan
        original_send = self.fcm.send

        async def get(token, path, workspace=None):
            nonlocal injected
            if path == "/api/inbox/" and workspace == self.ws and not injected:
                self.assertTrue(self.sockets, "Authenticate WS before the initial REST snapshot")
                injected = True
                self.inbox.append(fresh[0])
                self.messages.append(fresh[1])
                for kind, row in zip(("issue", "chat"), fresh):
                    await self.sockets[-1].send_json(self.source_event(kind, row))
            return await original_get(token, path, workspace)

        async def scan(user, token):
            nonlocal scans
            result = await original_scan(user, token)
            scans += 1
            if scans >= 3:
                scans_done.set()
            return result

        async def send(token, data):
            result = await original_send(token, data)
            if len(self.sent) == 2:
                captured.set()
            return result

        self.upstream.get, self.relay.scan, self.fcm.send = get, scan, send
        with patch("relay.time.time", return_value=second + .25):
            await self.bind()
            worker = asyncio.create_task(self.relay.run())
            try:
                await asyncio.wait_for(scans_done.wait(), 5)
                await asyncio.wait_for(captured.wait(), 5)
                async with self.relay.lock(self.user):
                    pass
                self.assertEqual(len(self.sent), 2)
                sources = []
                for _, data in self.sent:
                    target = self.store.open(self.store.db.execute("SELECT target FROM delivery WHERE id=?", (data["delivery_id"],)).fetchone()[0], data["delivery_id"])
                    sources.append(target.get("inbox_id") or target["message_id"])
                self.assertCountEqual(sources, [row["id"] for row in fresh])
            finally:
                worker.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await worker
                await self.relay.close()

    async def test_live_identity_survives_incomplete_snapshot_and_sqlite_reopen(self):
        second = int(time.time())
        stamp = datetime.fromtimestamp(second, timezone.utc).isoformat(timespec="seconds")
        fresh = [self.inbox_row(created_at=stamp), self.message(created_at=stamp)]
        self.inbox.append(self.inbox_row(created_at=stamp))
        self.messages.append(self.message(created_at=stamp))
        self.inbox.append(fresh[0])
        self.messages.append(fresh[1])
        original_get = self.upstream.get

        async def incomplete(token, path, workspace=None):
            if path == "/api/chat/sessions":
                raise UpstreamError(503)
            return await original_get(token, path, workspace)

        with patch("relay.time.time", return_value=second + .25):
            await self.bind()
            self.upstream.get = incomplete
            for kind, row in zip(("issue", "chat"), fresh):
                with self.assertRaises(UpstreamError):
                    await self.relay.event(self.user, self.pat, self.source_event(kind, row))
            self.assertFalse(self.store.snapshot_ready(self.user, self.ws, time.time(), self.config.ttl))
            self.assertEqual(self.store.db.execute("SELECT count(*) FROM baseline_event WHERE live=1").fetchone()[0], 2)
            self.assertEqual(self.store.db.execute("SELECT count(*) FROM delivery").fetchone()[0], 0)
            self.upstream.get = original_get
            await self.reopen()
            await self.relay.scan(self.user, self.pat)
            await self.relay.send_pending()
            await self.relay.scan(self.user, self.pat)
            await self.relay.send_pending()
            self.assertEqual(len(self.sent), 2)
            self.assertEqual(self.store.db.execute("SELECT count(*) FROM delivery").fetchone()[0], 2)

    async def test_observed_live_ids_before_workspace_snapshot_keep_their_ttl(self):
        second = int(time.time())
        stamp = datetime.fromtimestamp(second, timezone.utc).isoformat(timespec="seconds")
        fresh = [self.inbox_row(created_at=stamp), self.message(created_at=stamp)]
        self.inbox.extend([self.inbox_row(created_at=stamp), fresh[0]])
        self.messages.extend([self.message(created_at=stamp), fresh[1]])
        original_get = self.upstream.get
        with patch("relay.time.time", return_value=second + .25) as clock:
            await self.bind()

            async def delayed_discovery(token, path, workspace=None):
                if path == "/api/workspaces":
                    clock.return_value = second + 2.25
                return await original_get(token, path, workspace)

            self.upstream.get = delayed_discovery
            for kind, row in zip(("issue", "chat"), fresh):
                await self.relay.event(self.user, self.pat, self.source_event(kind, row))
            await self.relay.send_pending()
            await self.relay.scan(self.user, self.pat)
            await self.relay.send_pending()
            self.assertEqual(len(self.sent), 2)
            targets = [self.store.open(row["target"], row["id"]) for row in self.store.db.execute("SELECT * FROM delivery")]
            self.assertCountEqual([target.get("inbox_id") or target["message_id"] for target in targets], [row["id"] for row in fresh])

    async def test_read_boundary_history_and_expired_snapshot_do_not_replay(self):
        second = int(time.time())
        stamp = datetime.fromtimestamp(second, timezone.utc).isoformat(timespec="seconds")
        self.inbox.append(self.inbox_row(created_at=stamp, read=True))
        self.messages.append(self.message(created_at=stamp))
        self.unread = False
        with patch("relay.time.time", return_value=second + .25) as clock:
            await self.baseline()
            self.inbox[0]["read"] = False
            self.unread = True
            self.inbox.append(self.inbox_row(created_at=stamp))
            self.messages.append(self.message(created_at=stamp))
            await self.relay.scan(self.user, self.pat)
            await self.relay.send_pending()
            self.assertEqual(len(self.sent), 2)
            clock.return_value = second + 901.25
            self.store.cleanup(time.time())
            self.assertEqual(self.store.db.execute("SELECT count(*) FROM baseline_event").fetchone()[0], 0)
            fresh_stamp = datetime.fromtimestamp(second + 901, timezone.utc).isoformat(timespec="seconds")
            self.inbox.append(self.inbox_row(created_at=fresh_stamp))
            self.messages.append(self.message(created_at=fresh_stamp))
            await self.relay.scan(self.user, self.pat)
            await self.relay.send_pending()
            await self.relay.scan(self.user, self.pat)
            await self.relay.send_pending()
            self.assertEqual(len(self.sent), 4)
            self.assertEqual(self.store.db.execute("SELECT count(*) FROM delivery").fetchone()[0], 2)
            self.assertEqual(self.store.db.execute("SELECT count(*) FROM baseline_event").fetchone()[0], 0)

    async def test_initialized_inbox_is_not_blocked_by_chat_scan_failure(self):
        await self.baseline()
        self.inbox.append(self.inbox_row())
        original_get = self.upstream.get

        async def failed_chat(token, path, workspace=None):
            if path == "/api/chat/sessions":
                raise UpstreamError(503)
            return await original_get(token, path, workspace)

        self.upstream.get = failed_chat
        with self.assertRaises(UpstreamError):
            await self.relay.scan(self.user, self.pat)
        await self.relay.send_pending()
        self.assertEqual(len(self.sent), 1)
        self.upstream.get = original_get
        await self.relay.scan(self.user, self.pat)
        await self.relay.send_pending()
        self.assertEqual(len(self.sent), 1)

    async def test_chat_detail_access_and_list_unread_are_distinct_contracts(self):
        await self.baseline()
        self.messages.append(self.message())
        detail = await self.upstream.get(self.pat, "/api/chat/sessions/" + self.chat, self.ws)
        listed = (await self.upstream.get(self.pat, "/api/chat/sessions", self.ws))[0]
        self.assertFalse(detail["has_unread"])
        self.assertEqual(detail["unread_count"], 0)
        self.assertIsNone(detail["last_message"])
        self.assertTrue(listed["has_unread"])
        await self.relay.scan(self.user, self.pat)
        await self.relay.send_pending()
        self.assertEqual(len(self.sent), 1)
        self.assertEqual((await self.resolve()).status, 200)
        self.messages.append(self.message())
        await self.relay.scan(self.user, self.pat)
        self.unread = False
        await self.relay.send_pending()
        self.assertEqual(len(self.sent), 1)
        self.unread = True
        self.messages.append(self.message())
        await self.relay.scan(self.user, self.pat)
        self.access = False
        await self.relay.send_pending()
        self.assertEqual(len(self.sent), 1)
        self.assertEqual((await self.resolve()).status, 401)

    async def test_bound_pat_rotation_preserves_lease_queue_and_other_installations(self):
        await self.baseline()
        self.inbox.append(self.inbox_row())
        await self.relay.scan(self.user, self.pat)
        expires = self.store.db.execute("SELECT expires FROM account WHERE user=?", (self.user,)).fetchone()[0]
        before = self.store.db.execute("SELECT id FROM delivery").fetchone()[0]
        # A second phone authorizes but never registers (permission/FCM unavailable).
        response = await self.client.post("/v1/authorize", headers=self.headers, json={"credential": self.pat})
        self.assertEqual(response.status, 204)
        response = await self.client.post("/v1/authorize", headers=self.headers, json={"credential": self.rotated_pat})
        self.assertEqual(response.status, 204)
        self.assertEqual(self.store.accounts()[self.user], self.rotated_pat)
        self.assertEqual(self.store.db.execute("SELECT expires FROM account WHERE user=?", (self.user,)).fetchone()[0], expires)
        self.store.cleanup(time.time() + 301)
        self.assertIn(self.user, self.store.accounts())
        self.assertEqual(self.store.db.execute("SELECT active FROM device").fetchone()[0], 1)
        self.assertEqual(self.store.db.execute("SELECT id FROM delivery").fetchone()[0], before)
        self.assertEqual(self.store.db.execute("SELECT count(*) FROM baseline").fetchone()[0], 2)
        await self.relay.send_pending()
        self.assertEqual(len(self.sent), 1)
        self.store.revoke(self.registration | {"generation": 3}, self.config)
        self.assertNotIn(self.user, self.store.accounts())
        self.assertEqual(self.store.db.execute("SELECT count(*) FROM delivery").fetchone()[0], 0)

    async def test_new_unbound_and_expired_grants_only_receive_short_enrollment_window(self):
        self.store.authorize(self.user, self.pat)
        expires = self.store.db.execute("SELECT expires FROM account").fetchone()[0]
        self.assertAlmostEqual(expires, time.time() + 300, delta=2)
        self.store.cleanup(time.time() + 301)
        self.assertNotIn(self.user, self.store.accounts())
        await self.bind()
        self.store.db.execute("UPDATE account SET expires=0")
        self.store.db.commit()
        self.store.authorize(self.user, self.pat)
        expires = self.store.db.execute("SELECT expires FROM account").fetchone()[0]
        self.assertAlmostEqual(expires, time.time() + 300, delta=2)
        self.store.cleanup(time.time() + 301)
        self.assertEqual(self.store.db.execute("SELECT active FROM device").fetchone()[0], 0)

    async def test_issue_and_chat_rest_to_fcm_pointer_to_authenticated_resolution(self):
        await self.baseline()
        self.inbox.append(self.inbox_row())
        self.messages.append(self.message())
        await self.relay.scan(self.user, self.pat)
        await self.relay.scan(self.user, self.pat)
        await self.relay.send_pending()
        self.assertEqual(len(self.sent), 2)
        kinds = set()
        for _, payload in list(self.sent):
            self.assertEqual(set(payload), {"v", "delivery_id", "binding_id", "backend_id", "generation", "expires_at"})
            self.assertNotIn("Private", json.dumps(payload))
            self.assertNotIn(self.pat, json.dumps(payload))
            saved = self.sent[-1]
            self.sent[-1] = ("", payload)
            response = await self.resolve()
            self.assertEqual(response.status, 200, await response.text())
            target = await response.json()
            kinds.add(target["kind"])
            self.assertEqual(target["workspace"], "source")
            self.sent[-1] = saved
        self.assertEqual(kinds, {"issue", "chat"})
        self.assertEqual(self.page_calls[0], {"limit": "100"})
        self.assertIn(("/api/notification-preferences", self.ws), self.requests)

    async def test_preview_returns_clean_issue_and_chat_content_without_fcm_payload_data(self):
        await self.baseline()
        issue_row = self.inbox_row(title="Private issue title", body="Private issue body")
        chat_message = self.message(content="Private chat body")
        self.inbox.append(issue_row)
        self.messages.append(chat_message)
        await self.relay.scan(self.user, self.pat)
        await self.relay.scan(self.user, self.pat)
        await self.relay.send_pending()
        self.assertEqual(len(self.sent), 2)
        self.assertTrue(all("Private" not in json.dumps(payload) for _, payload in self.sent))

        previews = {}
        for _, payload in self.sent:
            row = self.store.db.execute("SELECT * FROM delivery WHERE id=?", (payload["delivery_id"],)).fetchone()
            target = self.store.open(row["target"], row["id"])
            response = await self.preview(payload["delivery_id"])
            self.assertEqual(response.status, 200, await response.text())
            previews[target["kind"]] = await response.json()

        self.assertEqual(previews["issue"], {"kind": "issue", "status": "in_review",
                                              "title": self.issue_title})
        self.assertEqual(previews["chat"], {"kind": "chat", "title": self.chat_title,
                                            "comment_summary": "Private chat body"})

        self.issue_status = "customer_review"
        self.issue_status_name = "客户审核"
        response = await self.preview(next(payload["delivery_id"] for _, payload in self.sent
                                            if self.store.open(
                                                self.store.db.execute("SELECT target FROM delivery WHERE id=?",
                                                                      (payload["delivery_id"],)).fetchone()[0],
                                                payload["delivery_id"])["kind"] == "issue"))
        self.assertEqual(response.status, 200)
        self.assertEqual(await response.json(), {"kind": "issue", "status": "customer_review",
                                                  "status_name": "客户审核", "title": self.issue_title})

    async def test_preview_prefers_trigger_comment_skips_tombstones_and_cleans_markdown(self):
        trigger = self.comment(content="# [@Ray](mention://member/" + self.user + ") **Review**\n> keep this")
        self.comments.extend([
            self.comment(created_at=date(-2), content="Older comment"),
            trigger,
            self.comment(created_at=date(1), content="Newest comment"),
            self.comment(created_at=date(2), content="Deleted newest", deleted_at=date(2)),
        ])
        await self.baseline()
        self.inbox.append(self.inbox_row(details={"comment_id": trigger["id"]}))
        await self.relay.scan(self.user, self.pat)
        await self.relay.send_pending()
        issue_delivery = next(
            payload["delivery_id"] for _, payload in self.sent
            if self.store.open(
                self.store.db.execute("SELECT target FROM delivery WHERE id=?", (payload["delivery_id"],)).fetchone()[0],
                payload["delivery_id"])["kind"] == "issue"
        )

        response = await self.preview(issue_delivery)
        self.assertEqual(response.status, 200)
        self.assertEqual((await response.json())["comment_summary"], "@Ray Review keep this")
        self.assertEqual(self.store.open(
            self.store.db.execute("SELECT target FROM delivery WHERE id=?", (issue_delivery,)).fetchone()[0],
            issue_delivery,
        )["comment_id"], trigger["id"])
        self.assertNotIn(trigger["content"], json.dumps(self.sent))
        self.assertNotIn(trigger["content"], json.dumps(self.requests))

        self.inbox.append(self.inbox_row())
        await self.relay.scan(self.user, self.pat)
        await self.relay.send_pending()
        fallback_delivery = next(
            payload["delivery_id"] for _, payload in self.sent
            if self.store.open(
                self.store.db.execute("SELECT target FROM delivery WHERE id=?", (payload["delivery_id"],)).fetchone()[0],
                payload["delivery_id"])["kind"] == "issue"
                and payload["delivery_id"] != issue_delivery
        )
        response = await self.preview(fallback_delivery)
        self.assertEqual((await response.json())["comment_summary"], "Newest comment")

    async def test_preview_comment_summary_is_bounded_and_failures_degrade(self):
        long_comment = self.comment(content="# " + ("word " * 100))
        self.comments.extend([self.comment(created_at=date(-1), content="Older comment"), long_comment])
        await self.baseline()
        self.inbox.append(self.inbox_row())
        await self.relay.scan(self.user, self.pat)
        await self.relay.send_pending()
        issue_delivery = next(
            payload["delivery_id"] for _, payload in self.sent
            if self.store.open(
                self.store.db.execute("SELECT target FROM delivery WHERE id=?", (payload["delivery_id"],)).fetchone()[0],
                payload["delivery_id"])["kind"] == "issue"
        )
        response = await self.preview(issue_delivery)
        summary = (await response.json())["comment_summary"]
        self.assertLessEqual(len(summary), 220)
        self.assertTrue(summary.endswith("…"))

        self.comments_error = True
        response = await self.preview(issue_delivery)
        self.assertEqual(await response.json(), {"kind": "issue", "status": "in_review",
                                                  "title": self.issue_title})

    async def test_chat_preview_uses_target_message_then_degrades_on_message_failure(self):
        self.comments.clear()
        await self.baseline()
        target = self.message(content="Target **reply**")
        self.messages.extend([target, self.message(content="Newer reply")])
        await self.relay.scan(self.user, self.pat)
        await self.relay.send_pending()
        chat_delivery = next(
            payload["delivery_id"] for _, payload in self.sent
            if self.store.open(
                self.store.db.execute("SELECT target FROM delivery WHERE id=?", (payload["delivery_id"],)).fetchone()[0],
                payload["delivery_id"])["kind"] == "chat"
                and self.store.open(
                    self.store.db.execute("SELECT target FROM delivery WHERE id=?", (payload["delivery_id"],)).fetchone()[0],
                    payload["delivery_id"])["message_id"] == target["id"]
        )
        response = await self.preview(chat_delivery)
        self.assertEqual((await response.json())["comment_summary"], "Target reply")
        self.messages_error = True
        response = await self.preview(chat_delivery)
        self.assertEqual(await response.json(), {"kind": "chat", "title": self.chat_title})

    async def test_preview_rejects_wrong_capability_and_suppresses_stale_state(self):
        await self.baseline()
        self.inbox.append(self.inbox_row())
        await self.relay.scan(self.user, self.pat)
        await self.relay.scan(self.user, self.pat)
        await self.relay.send_pending()
        issue_delivery = next(
            payload["delivery_id"] for _, payload in self.sent
            if self.store.open(
                self.store.db.execute("SELECT target FROM delivery WHERE id=?", (payload["delivery_id"],)).fetchone()[0],
                payload["delivery_id"])["kind"] == "issue"
        )

        for updates in ({"secret": "00" * 32}, {"binding_id": new_id()}, {"generation": 3},
                         {"installation_id": new_id()}):
            response = await self.preview(issue_delivery, updates)
            self.assertIn(response.status, (403, 404))

        self.inbox[-1]["read"] = True
        response = await self.preview(issue_delivery)
        self.assertEqual(response.status, 200)
        self.assertEqual(await response.json(), {"suppressed": True})

        self.store.db.execute("UPDATE delivery SET expires=0 WHERE id=?", (issue_delivery,))
        self.store.db.commit()
        response = await self.preview(issue_delivery)
        self.assertEqual(response.status, 404)

    async def test_preview_fetches_independent_upstream_reads_concurrently(self):
        self.comments.append(self.comment(content="Concurrent comment summary"))
        await self.baseline()
        self.inbox.append(self.inbox_row())
        self.messages.append(self.message(content="Concurrent chat summary"))
        await self.relay.scan(self.user, self.pat)
        await self.relay.send_pending()
        deliveries = {}
        for _, payload in self.sent:
            raw_target = self.store.db.execute(
                "SELECT target FROM delivery WHERE id=?", (payload["delivery_id"],)
            ).fetchone()[0]
            deliveries[self.store.open(raw_target, payload["delivery_id"])["kind"]] = payload["delivery_id"]

        original_get = self.upstream.get
        for kind, expected_paths in (
            (
                "issue",
                {
                    "/api/notification-preferences",
                    "/api/issues/" + self.issue,
                    "/api/inbox/",
                    "/api/issues/" + self.issue + "/comments",
                },
            ),
            (
                "chat",
                {
                    "/api/notification-preferences",
                    "/api/chat/sessions/" + self.chat,
                    "/api/chat/sessions",
                    f"/api/chat/sessions/{self.chat}/messages/page",
                },
            ),
        ):
            in_flight = set()
            all_arrived = asyncio.Event()

            async def synchronized_get(token, path, workspace=None, max_bytes=8 * 1024 * 1024):
                base_path = path.split("?", 1)[0]
                if base_path in expected_paths:
                    in_flight.add(base_path)
                    if in_flight == expected_paths:
                        all_arrived.set()
                    await asyncio.wait_for(all_arrived.wait(), 2)
                return await original_get(token, path, workspace, max_bytes=max_bytes)

            self.upstream.get = synchronized_get
            try:
                response = await self.preview(deliveries[kind])
                self.assertEqual(response.status, 200)
                body = await response.json()
                self.assertEqual(in_flight, expected_paths)
                if kind == "issue":
                    self.assertEqual(body["comment_summary"], "Concurrent comment summary")
                else:
                    self.assertEqual(body["comment_summary"], "Concurrent chat summary")
            finally:
                self.upstream.get = original_get

    async def test_preview_suppresses_promptly_when_muted_and_cancels_slow_sibling_reads(self):
        self.comments.append(self.comment(content="Should stay suppressed"))
        await self.baseline()
        self.inbox.append(self.inbox_row())
        self.messages.append(self.message(content="Should stay suppressed"))
        await self.relay.scan(self.user, self.pat)
        await self.relay.send_pending()
        deliveries = {}
        for _, payload in self.sent:
            raw_target = self.store.db.execute(
                "SELECT target FROM delivery WHERE id=?", (payload["delivery_id"],)
            ).fetchone()[0]
            deliveries[self.store.open(raw_target, payload["delivery_id"])["kind"]] = payload["delivery_id"]

        loop = asyncio.get_running_loop()
        loop_errors = []
        previous_handler = loop.get_exception_handler()
        loop.set_exception_handler(lambda _loop, context: loop_errors.append(context))
        original_get = self.upstream.get
        try:
            cases = (
                (
                    "issue",
                    {"system_notifications": "muted"},
                    {
                        "/api/issues/" + self.issue,
                        "/api/inbox/",
                        "/api/issues/" + self.issue + "/comments",
                    },
                ),
                (
                    "chat",
                    {"system_notifications": "muted"},
                    {
                        "/api/chat/sessions/" + self.chat,
                        "/api/chat/sessions",
                        f"/api/chat/sessions/{self.chat}/messages/page",
                    },
                ),
                (
                    "chat",
                    {"chat_replies": "muted"},
                    {
                        "/api/chat/sessions/" + self.chat,
                        "/api/chat/sessions",
                        f"/api/chat/sessions/{self.chat}/messages/page",
                    },
                ),
            )
            for kind, pref, slow_paths in cases:
                self.prefs[self.ws] = pref
                started = set()
                cancelled = set()
                never = asyncio.Event()

                async def slow_siblings(token, path, workspace=None, max_bytes=8 * 1024 * 1024):
                    base_path = path.split("?", 1)[0]
                    if base_path in slow_paths:
                        started.add(base_path)
                        try:
                            await never.wait()
                        except asyncio.CancelledError:
                            cancelled.add(base_path)
                            raise
                    return await original_get(token, path, workspace, max_bytes=max_bytes)

                self.upstream.get = slow_siblings
                response = await asyncio.wait_for(self.preview(deliveries[kind]), 0.5)
                self.assertEqual(response.status, 200)
                self.assertEqual(await response.json(), {"suppressed": True})
                self.assertEqual(cancelled, started)
                self.assertTrue(started, f"expected sibling tasks to start for {kind}/{pref}")

            # Also verify non-preference suppression gates (read inbox / read chat) short-circuit slow siblings.
            self.prefs[self.ws] = {}
            self.inbox[-1]["read"] = True
            self.unread = False
            for kind, slow_paths in (
                ("issue", {"/api/issues/" + self.issue, "/api/issues/" + self.issue + "/comments"}),
                ("chat", {"/api/chat/sessions/" + self.chat, f"/api/chat/sessions/{self.chat}/messages/page"}),
            ):
                started = set()
                cancelled = set()
                never = asyncio.Event()

                async def slow_non_gate(token, path, workspace=None, max_bytes=8 * 1024 * 1024):
                    base_path = path.split("?", 1)[0]
                    if base_path in slow_paths:
                        started.add(base_path)
                        try:
                            await never.wait()
                        except asyncio.CancelledError:
                            cancelled.add(base_path)
                            raise
                    return await original_get(token, path, workspace, max_bytes=max_bytes)

                self.upstream.get = slow_non_gate
                response = await asyncio.wait_for(self.preview(deliveries[kind]), 0.5)
                self.assertEqual(response.status, 200)
                self.assertEqual(await response.json(), {"suppressed": True})
                self.assertEqual(cancelled, started)

            await asyncio.sleep(0)
            self.assertEqual(loop_errors, [])
        finally:
            self.upstream.get = original_get
            loop.set_exception_handler(previous_handler)

    async def test_ws_auth_ack_both_events_and_reconnect_backfill(self):
        await self.baseline()
        task = asyncio.create_task(self.relay.socket(self.user, self.pat, self.ws))
        try:
            await asyncio.wait_for(self.connected.wait(), 2)
            for event in ("inbox:new", "chat:reply_notification"):
                self.scanned.clear()
                if event == "inbox:new":
                    self.inbox.append(self.inbox_row())
                else:
                    self.messages.append(self.message())
                await self.sockets[-1].send_json({"type": event, "payload": {"workspace_id": self.ws}})
                await asyncio.wait_for(self.scanned.wait(), 2)
                # Wait for this scan's second workspace, not just its first HTTP request.
                async with self.relay.lock(self.user):
                    pass
            await self.relay.send_pending()
            self.assertEqual(len(self.sent), 2)
            self.connected.clear()
            await self.sockets[-1].close()
            self.inbox.append(self.inbox_row())
            await asyncio.wait_for(self.connected.wait(), 4)
            async with self.relay.lock(self.user):
                pass
            # The periodic REST pass is also a fallback if the socket dies before ack.
            await self.relay.scan(self.user, self.pat)
            await self.relay.send_pending()
            self.assertEqual(len(self.sent), 3)
        finally:
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task

    async def test_first_baseline_expiry_and_invalid_chat_kinds(self):
        self.inbox.append(self.inbox_row(created_at=date(-10)))
        self.messages.append(self.message(created_at=date(-10)))
        await self.baseline()
        await self.relay.send_pending()
        self.assertEqual(self.sent, [])
        for changes in ({"role": "user"}, {"message_kind": "no_response"}, {"failure_reason": "failed"}, {"task_id": None}, {"content": " "}):
            self.messages.append(self.message(**changes))
        self.inbox.append(self.inbox_row(created_at=date(-4000)))
        await self.relay.scan(self.user, self.pat)
        await self.relay.send_pending()
        self.assertEqual(self.sent, [])

    async def test_preferences_reads_archive_snooze_and_permission_loss(self):
        await self.baseline()
        for changes in ({"read": True}, {"archived": True}, {"snoozed_until": date(600)}, {"recipient_id": self.other}):
            self.inbox.append(self.inbox_row(**changes))
        self.inbox.append(self.inbox_row())
        self.messages.append(self.message())
        await self.relay.scan(self.user, self.pat)
        self.prefs[self.ws] = {"system_notifications": "muted"}
        await self.relay.send_pending()
        self.assertEqual(self.sent, [])
        self.prefs[self.ws] = {"chat_replies": "muted"}
        self.inbox.append(self.inbox_row())
        self.messages.append(self.message())
        await self.relay.scan(self.user, self.pat)
        await self.relay.send_pending()
        self.assertEqual(len(self.sent), 1)
        self.access = False
        response = await self.resolve()
        self.assertEqual(response.status, 401)
        self.inbox.append(self.inbox_row())
        self.access = True
        await self.relay.scan(self.user, self.pat)
        self.access = False
        await self.relay.send_pending()
        self.assertEqual(len(self.sent), 1)

    async def test_state_changed_after_queueing_is_rechecked_at_dispatch(self):
        await self.baseline()
        self.inbox.append(self.inbox_row())
        self.messages.append(self.message())
        await self.relay.scan(self.user, self.pat)
        self.inbox[-1]["read"] = True
        self.unread = False
        await self.relay.send_pending()
        self.assertEqual(self.sent, [])
        self.assertEqual(self.store.db.execute("SELECT count(*) FROM delivery WHERE state='suppressed'").fetchone()[0], 2)

    async def test_restart_queue_retry_cap_expiry_and_invalid_token(self):
        await self.baseline()
        self.inbox.append(self.inbox_row())
        await self.relay.scan(self.user, self.pat)
        self.store.db.close()
        self.store = Store(self.config.database, self.config.key)
        self.relay.store = self.store
        self.send_result = "retry"
        await self.relay.send_pending()
        row = self.store.db.execute("SELECT * FROM delivery").fetchone()
        self.assertEqual(row["attempts"], 1)
        self.assertGreater(row["due"], time.time())
        for attempt in range(5):
            self.store.db.execute("UPDATE delivery SET due=0")
            self.store.db.commit()
            await self.relay.send_pending()
        row = self.store.db.execute("SELECT * FROM delivery").fetchone()
        self.assertEqual((row["state"], row["attempts"]), ("failed", 6))
        self.inbox.append(self.inbox_row())
        await self.relay.scan(self.user, self.pat)
        self.send_result = "unregistered"
        await self.relay.send_pending()
        self.assertEqual(self.store.db.execute("SELECT active FROM device").fetchone()[0], 0)
        self.store.cleanup(time.time() + 4000)
        self.assertEqual(self.store.db.execute("SELECT count(*) FROM delivery").fetchone()[0], 0)

    async def test_cross_user_device_binding_generation_and_logout(self):
        await self.baseline()
        self.inbox.append(self.inbox_row())
        await self.relay.scan(self.user, self.pat)
        await self.relay.send_pending()
        for data, headers in (({}, {"Authorization": "Bearer other"}), ({"secret": "cd" * 32}, None),
                              ({"binding_id": new_id()}, None), ({"generation": 1}, None),
                              ({"installation_id": new_id()}, None), ({"delivery_id": new_id()}, None)):
            response = await self.resolve(data, headers)
            self.assertEqual(response.status, 404)
        response = await self.client.put("/v1/registration", headers=self.headers,
                                         json=self.registration | {"secret": "cd" * 32, "generation": 3})
        self.assertEqual(response.status, 409)
        revoke = {k: self.registration[k] for k in ("installation_id", "secret")}
        response = await self.client.post("/v1/revoke", json=revoke | {"generation": 3})
        self.assertEqual(response.status, 204)
        response = await self.client.put("/v1/registration", headers=self.headers, json=self.registration)
        self.assertEqual(response.status, 403)  # last-device revoke also destroys the PAT
        self.assertNotIn(self.user, self.store.accounts())
        self.assertEqual((await self.resolve()).status, 404)
        self.store.authorize(self.other, "other")
        self.store.bind(self.other, self.registration | {"generation": 4, "binding_id": new_id()}, self.config)
        with self.assertRaises(web.HTTPConflict):
            self.store.bind(self.user, self.registration, self.config)

    async def test_revoke_before_register_prevents_delayed_binding_and_pat_rotation(self):
        await self.bind()
        self.store.revoke(self.registration | {"generation": 3}, self.config)
        self.store.authorize(self.user, self.pat)
        with self.assertRaises(web.HTTPConflict):
            self.store.bind(self.user, self.registration, self.config)
        await self.client.put("/v1/registration", headers=self.headers, json=self.registration | {"generation": 4, "binding_id": new_id()})
        self.revoked = True
        self.inbox.append(self.inbox_row())
        self.store.cutoff(self.user, self.ws, time.time() - 1)
        # Persisted user authentication is rechecked immediately before every send.
        self.store.enqueue(self.user, {"kind": "issue", "workspace_id": self.ws, "issue_id": self.issue}, "e", time.time(), self.config, time.time())
        await self.relay.send_pending()
        self.assertEqual(self.sent, [])
        self.assertNotIn(self.user, self.store.accounts())

    async def test_first_registration_revocation_ticket_and_token_ownership(self):
        unknown = self.registration | {"generation": 3}
        response = await self.client.post("/v1/revoke", json=unknown)
        self.assertEqual(response.status, 403)
        self.store.authorize(self.user, self.pat)
        config = await self.client.get("/v1/config", headers=self.headers)
        ticket = (await config.json())["revocation_ticket"]
        response = await self.client.post("/v1/revoke", json=unknown | {"revocation_ticket": ticket})
        self.assertEqual(response.status, 204)
        with self.assertRaises(web.HTTPConflict):
            self.store.bind(self.user, self.registration, self.config)
        self.store.bind(self.user, self.registration | {"generation": 4}, self.config)
        with self.assertRaises(web.HTTPConflict):
            self.store.bind(self.user, self.registration | {"installation_id": new_id()}, self.config)
        with self.assertRaises(web.HTTPForbidden):
            self.store.check_ticket(ticket[:-1] + ("1" if ticket[-1] != "1" else "2"), self.config)

    async def test_protocol_rejects_wrong_pat_origins_config_and_expired_delivery(self):
        response = await self.client.post("/v1/authorize", headers=self.headers, json={"credential": "mat_" + "a" * 40})
        self.assertEqual(response.status, 400)
        response = await self.client.post("/v1/authorize", headers={"Authorization": "Bearer other"}, json={"credential": self.pat})
        self.assertEqual(response.status, 403)
        await self.bind()
        for updates in ({"backend_id": new_id()}, {"package_name": "other"}, {"project_id": "other"}, {"generation": True}):
            response = await self.client.put("/v1/registration", headers=self.headers, json=self.registration | updates)
            self.assertEqual(response.status, 400)
        await self.relay.scan(self.user, self.pat)
        self.inbox.append(self.inbox_row())
        await self.relay.scan(self.user, self.pat)
        await self.relay.send_pending()
        self.store.db.execute("UPDATE delivery SET expires=0")
        self.store.db.commit()
        self.assertEqual((await self.resolve()).status, 404)
        health = await self.client.get("/healthz")
        self.assertEqual(health.status, 200)
        self.assertEqual(health.headers["Cache-Control"], "no-store")
        with self.assertRaises(UpstreamError):
            await self.upstream.get(self.pat, "/redirect")
        for token in ("mat_x", "mdt_x"):
            with self.assertRaises(UpstreamError):
                await self.upstream.identity(token)

    async def test_credentials_tokens_and_targets_are_encrypted_and_aad_isolates_rows(self):
        await self.bind()
        credential = self.store.db.execute("SELECT credential FROM account").fetchone()[0]
        self.assertNotIn(self.pat.encode(), credential)
        payload = self.store.db.execute("SELECT payload FROM device").fetchone()[0]
        self.assertNotIn(self.registration["token"].encode(), payload)
        self.assertEqual(self.store.open(credential, self.user), self.pat)
        with self.assertRaises(InvalidTag):
            self.store.open(credential, self.other)
        with self.assertRaises(InvalidTag):
            Store(":memory:", os.urandom(32)).open(credential, self.user)
        self.store.cleanup(time.time() + 31 * 86400)
        self.assertEqual(self.store.accounts(), {})


class Boundaries(unittest.IsolatedAsyncioTestCase):
    async def test_preview_summary_strips_markdown_and_control_characters(self):
        summary = clean_preview_summary(
            "## Result\n\n| A | B |\n| --- | --- |\n"
            "[DAT-123](mention://issue/123) **done**\n```\nsecret\n``` \u0000"
        )
        self.assertEqual(summary, "Result | A | B | DAT-123 done secret")

    async def test_origin_and_dns_ssrf_guards(self):
        for value in ("http://example.com", "https://user:secret@example.com", "https://example.com/path", "https://example.com?u=http://localhost", "file:///etc/passwd"):
            with self.assertRaises(ValueError):
                origin(value)
        config = Config("https://127.0.0.1", new_id(), "test-project", "ai.multica.mobile", os.urandom(32))
        with self.assertRaises(ValueError):
            Upstream(config, None)
        resolver = PublicResolver()
        resolver.delegate.resolve = AsyncMock(return_value=[{"host": "169.254.169.254"}])
        with self.assertRaises(OSError):
            await resolver.resolve("example.com")
        await resolver.close()

    async def test_pagination_contract_and_bounded_recovery(self):
        config = Config("https://example.com", new_id(), "test-project", "ai.multica.mobile", os.urandom(32))
        upstream = Upstream(config, None)
        cursor = {"created_at": date(-1), "id": new_id()}
        upstream.get = AsyncMock(side_effect=[{"messages": [{"created_at": date()}], "has_more": True, "next_cursor": cursor},
                                              {"messages": [{"created_at": date(-2)}], "has_more": False}])
        result = await upstream.messages("pat", new_id(), new_id(), time.time() - 10)
        self.assertEqual(len(result), 2)
        self.assertIn("before_created_at=", upstream.get.call_args_list[1].args[1])
        self.assertIn("before_id=" + cursor["id"], upstream.get.call_args_list[1].args[1])

    async def test_fcm_payload_and_invalid_token_classification(self):
        result = {"error": {"details": [{"errorCode": "UNREGISTERED"}]}}
        class Response:
            status = 404
            async def json(self, **kwargs):
                return result
            async def __aenter__(self):
                return self
            async def __aexit__(self, *args):
                pass
        class Session:
            def post(self, url, **kwargs):
                self.url, self.kwargs = url, kwargs
                return Response()
        session = Session()
        credentials = type("Credentials", (), {"valid": True, "token": "fake-oauth-token"})()
        sender = FCM("test-project", session, credentials, "ai.multica.mobile")
        payload = {"expires_at": str(int(time.time()) + 60), "delivery_id": new_id()}
        self.assertEqual(await sender.send("fake-fcm-token", payload), "unregistered")
        self.assertNotIn("notification", session.kwargs["json"]["message"])
        self.assertEqual(session.kwargs["json"]["message"]["data"], payload)
        self.assertEqual(session.kwargs["json"]["message"]["android"]["restricted_package_name"], "ai.multica.mobile")
        for status, expected in ((200, "sent"), (429, "retry"), (503, "retry"), (403, "retry"), (400, "failed")):
            result.clear()
            Response.status = status
            self.assertEqual(await sender.send("fake-fcm-token", payload), expected)
            if status == 429:
                self.assertGreaterEqual(sender.retry_after, 60)


if __name__ == "__main__":
    unittest.main()
