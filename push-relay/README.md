# Standalone Android push relay

This is an **independent, single-process service**, not a Multica API plugin.
It watches an existing Multica deployment using a user's explicitly authorized
personal access token (PAT), then sends short-lived data-only FCM pointers to
an adapted Android app. It does not import, modify, migrate, or upgrade
`server/`. No deployment or production credentials are supplied by this code.

## Architecture and trust decisions

```
existing Multica API + /ws -> relay-owned SQLite outbox -> FCM data pointer
    -> Android native binding/expiry gate -> authenticated relay preview
    -> local notification -> authenticated relay resolution -> workspace navigation
```

- Each relay trusts **one operator-configured upstream origin**. The APK embeds
  one relay/upstream pair. Requests, FCM payloads, and links cannot choose either
  origin. Android relay requests use a dedicated native HTTPS transport pinned to
  application metadata, including its route/method policy and anonymous revocation
  path. All redirects are declined, cookies/cache are disabled, and time/body limits
  apply. This native policy is separate from the app's general API transport.
  To support another backend, deploy another relay and deliberately
  configure a matching build. Custom backend changes remain supported for normal
  app usage, but do not silently authorize an unrelated relay.
- The relay is a full-account credential custodian. PATs are **not scoped to
  read-only notifications** in the existing API. Only consent if you trust its
  operator, host, proxy, encryption key, and backups with full account access.
  Never use an agent or daemon credential. `mat_` and `mdt_` are rejected.
- Authorization compares `GET /api/me` for the current mobile bearer and a
  dedicated `mul_` personal PAT; both must identify the same user. The JWT is
  used for that request only; the PAT is retained encrypted. Registration and
  target resolution revalidate the **current** bearer with the original API.
- AES-256-GCM encrypts PATs, FCM tokens and target mappings, with a fresh nonce
  and row-specific authenticated data. Capability secrets are SHA-256 hashed.
  Scheduling metadata, user/workspace/device IDs, generations, token hashes and
  dedupe keys are not encrypted; protect the entire volume and its backups.
- All upstream requests prohibit redirects. The actual DNS connector rejects
  non-global addresses (and literal private IPs) unless the operator explicitly
  opts into a fixed private/self-hosted origin. Enforce egress firewall rules as
  well. `RELAY_ALLOW_PRIVATE=true` also allows HTTP for isolated local tests;
  **do not use plaintext or an untrusted DNS/network for real credentials**.
- The relay's external listener **must** sit behind TLS, per-IP connection/request
  limits and network access controls. See `nginx.conf.example`. The Python app
  intentionally binds plain HTTP inside the container, has no CORS endpoints,
  and does not log request bodies, auth headers, tokens or upstream/FCM bodies.
  Do not enable a proxy, APM or HTTP debug mode that records these secrets.

## Protocol v1

All paths below belong to the **relay**, not the Multica backend. Bodies and
responses use JSON and `Cache-Control: no-store`. No caller-provided user ID,
upstream URL or redirect destination is trusted. Max request size is 16 KiB.

| Method and path | Authorization | Contract |
| --- | --- | --- |
| `POST /v1/authorize` | Current Multica user bearer | `{credential: personalPAT}`; validate both identities, encrypt PAT; 204. Also rotates a previous PAT. Unbound grants expire in five minutes. |
| `GET /v1/config` | Current user bearer | `{enabled, config: {backend_id, project_id, package_name}, revocation_ticket}`. `enabled` requires a stored, unexpired grant. |
| `PUT /v1/registration` | Current user bearer + existing PAT grant | `{installation_id, secret, generation, binding_id, token, backend_id, project_id, package_name}`; 204. IDs are UUIDs, secret is 32 random bytes as lowercase hex; generation is a positive safe integer. |
| `POST /v1/revoke` | Device capability, **no account bearer** | `{installation_id, secret, generation, revocation_ticket}`. Generation must exceed the saved generation; stale revokes return 409. An unknown installation requires a one-hour authenticated config ticket; a known installation needs only its original capability. |
| `POST /v1/resolve` | Current user bearer + device capability | `{delivery_id, installation_id, secret, binding_id, generation}`. Only a sent, unexpired pointer belonging to this exact user/device/binding resolves. Recheck original resource access before returning a typed target. |
| `POST /v1/preview` | Device capability, **no account bearer** | `{delivery_id, installation_id, secret, binding_id, generation}`. Only a sent, unexpired pointer belonging to this exact user/device/binding is eligible. Recheck current access, read/archive/snooze state and notification preferences, then return a bounded display record or `{suppressed:true}`. |
| `GET /healthz` | Internal network only | DB check, worker liveness, last successful upstream scan, aggregate failures and pending count; 503 for a stale worker. No user data. |

Issue target: `{kind: "issue", workspace_id, workspace, issue_id, comment_id}`.
Chat target: `{kind: "chat", workspace_id, workspace, chat_session_id, message_id}`.
Preview Issue response: `{kind:"issue", status, status_name?, title,
comment_summary?}`. The relay cleans and bounds these fields after the
authenticated upstream read; `status_name` is present for custom display names
and the Android client localizes built-in status keys. `comment_summary` is the
latest nonempty, nondeleted comment, preferring the inbox row's
`details.comment_id` when the row provides one. Preview Chat response is
`{kind:"chat", title, comment_summary?}`, using the target message when it is
available and otherwise the latest valid assistant reply. Summary reads use the
existing unparameterized v0.14.0 comments endpoint, a 512 KiB response cap and
a two-second relay-side timeout. A failed, oversized or empty summary read
is omitted and does not fail the preview; the response still contains the
status/title fields. A suppressed or rejected current state returns
`{suppressed:true}` or an HTTP 403/404, and never returns the resource title or
chat content. Summary text is cleaned of Markdown formatting, mention/link
targets, control characters and excess whitespace, then clipped to 220
characters. Comment/message bodies, titles and summaries are never logged.
The mobile client validates the schema, rereads the original Issue/Chat using
the current login and explicit source `X-Workspace-ID`, then navigates. Issue
clicks open the issue (without a comment anchor in this first relay). Chat
clicks deliberately open the **source workspace's chat-session list**, not an
arbitrary URL or a previously selected conversation in another workspace.
Permissions or parsing failures never authorize navigation. Existing screen
reads/mark-read behavior applies; receiving an FCM pointer does not mark read.

The **only FCM data fields** are strings:

```json
{"v":"1","delivery_id":"<uuid>","binding_id":"<uuid>","backend_id":"<uuid>","generation":"7","expires_at":"<unix-seconds>"}
```

There is no FCM `notification` section: the native service first verifies
binding and expiry, then asks the pinned relay for a short-lived preview over
HTTPS. The relay response is checked again against the current binding before
the native service records the delivery. The notification title is
`status: title` for Issues or `Chat reply: title` for Chat, and the optional
`comment_summary` becomes the private notification body. Without a summary,
the formatted title is used as the body so the notification remains useful
without an empty line. A preview timeout, network error or upstream failure
falls back to the generic APK-local text; an explicit suppression or lost
capability does not display an alert. The lock-screen public version stays
generic. No PAT, session token, private key, issue/chat ID, business title/body,
email, URL or workspace slug is sent to FCM. The Firebase service identity
exists only on the relay.

## Event recovery and its limits

1. A per-user/per-workspace `/ws?workspace_id=...` sends an auth first frame and
   **waits for `auth_ack`**. Both `inbox:new` and `chat:reply_notification` wake an
   authoritative REST scan. Only validated source identities are retained as
   short-lived live observations, never their payload text or a payload-supplied
   target. REST and the current binding/access checks remain authoritative.
   Native alerts are not duplicated by JS realtime banners.
2. Polling (60 seconds by default), every authenticated reconnect and relay
   restart scan both Inbox and Chat. A new workspace's initial snapshot starts
   **after WS authentication**, not in the worker's discovery poll. The relay
   keeps the precise start time, but REST comparison includes that entire second
   because the upstream serializes these timestamps to whole seconds.
   **Rounding alone is not the baseline:** an identity snapshot suppresses items
   already visible in that first second, including recent read Chat messages
   that could otherwise reappear when a new reply makes the session unread.
   IDs first appearing after the snapshot are new even in the same second.
   An authenticated live source identity wins if a concurrent event is also
   included in the initial snapshot. If workspace discovery delays snapshot
   startup, an already observed live ID can also bypass the later baseline's
   timestamp cutoff, but never its source TTL or the REST eligibility checks.
   Duplicate WS/REST observations still use the same durable source-ID dedupe
   and outbox transaction.
   The snapshot completion marker and historical identities commit together
   only after both REST paths succeed. Live identities survive an incomplete
   snapshot and SQLite reopen; an existing cutoff without a completed snapshot
   is conservatively snapshotted before using its boundary second. Snapshot
   metadata expires after the boundary recovery window; live observations are
   time-bounded as well. Reconnects do not reset baselines or source dedupe.
3. Inbox uses `GET /api/inbox/` (upstream's active, access-filtered list, max 2000
   rows). Only current `member` recipient rows tied to an issue are candidates.
   Issue-less notices and rows removed/archived/deleted before a scan cannot be
   reconstructed. Active snoozes are excluded by the upstream list; an explicit
   future `snoozed_until` is also suppressed.
4. Chat uses the current user's active, unread, direct session list and
   `/api/chat/sessions/{id}/messages/page?limit=100`, following
   `before_created_at` / `before_id` for at most 20 pages per session. Only normal,
   nonempty, successful assistant `message` rows with a task ID qualify.
   Channel sessions, failure/no-response/onboarding/wakeup rows are excluded.
   **History cannot reproduce all transient `chat:reply_notification` eligibility
   conditions** (for example, whether the source task had started when its reply
   was committed, or the exact per-message read watermark). Recovery is best
   effort, can coalesce/miss replies, and can alert on a normal recent historical
   reply that would not have produced that live event. Very large transcripts
   are bounded by the page and 8 MiB response limits. No replay API is assumed.
5. Each user/workspace/source-ID dedupe insert and all current-device outbox rows
   commit together. Targets expire **15 minutes from the source timestamp**, not
   15 minutes from each retry. Restart resumes the same delivery IDs. A pre-send
   fresh PAT identity, resource GET, recipient, source workspace preferences,
   unread/archive/snooze state and binding check suppress most stale alerts.
   `system_notifications=muted` suppresses both; `chat_replies=muted` also
   suppresses Chat. Inbox group preferences were applied by the upstream when
   creating rows. Muted/suppressed events are not replayed if enabled later.
6. A read, permission change, logout, or preference change can still race an
   already accepted FCM send. The relay cannot recall FCM. Native generation
   checks reject retired messages, and click-time reads recheck current access.
   Device-local dedupe retains the last 128 IDs; exactly-once display is not
   promised. A crash after provider acceptance can repeat a stable ID.

There is **no transaction with the upstream event bus** or atomic cross-endpoint
snapshot. With whole-second timestamps, a row already in the initial snapshot
cannot be classified as preexisting versus concurrent if its live identity was
never observed (for example, a lost connection/frame during initialization).
The conservative choice is historical suppression. Objects absent from the
initial API view, such as archived/inaccessible or list/page-truncated history,
also cannot be distinguished perfectly if they later appear in that same
boundary second. There is no absolute lossless recovery, timeliness/delivery
guarantee or automatic history replay for a newly registered device. Retained
history is intentionally short.

## Queue and credential lifecycle

SQLite WAL stores accounts, precise baselines, expiring baseline/live source
identities and snapshot completion markers, device capabilities/tombstones,
seen IDs and delivery states (`pending`, `sent`, `suppressed`, `failed`, `unregistered`).
Send at most six times, with exponential backoff plus jitter, max five-minute
base delay, bounded `Retry-After`, and at least 60 seconds for a 429. Retry only
within the original expiry. Only FCM's explicit `UNREGISTERED` disables a token;
an invalid payload does not. Accepted messages remain resolvable until expiry.
Expired targets and dedupe rows are deleted on worker ticks.

Each native installation keeps origin-scoped, no-backup device capabilities.
Newer generations supersede older ones; a wrong capability cannot replace a
binding, and an FCM token cannot be bound by a second installation. Logout,
backend/account switch, permission loss and explicit revoke synchronously retire
the native generation and cancel tray alerts before any network cleanup.
Offline revocation tombstones retry at the **original compiled trusted relay**
without an account bearer, even after a backend switch. A different build trust
configuration cannot send old capabilities to an unrelated relay. If changing
that build configuration, revoke old PATs/installations first; otherwise the
old grant is bounded by its lease/PAT expiry. A new account must explicitly grant
its own PAT. Token rotation while closed is reconciled on the next app launch;
stale-generation pushes are dropped in the meantime.

The last-device revoke or invalid token destroys the stored PAT and pending
mappings for that user. A successful registration refresh extends the grant to
30 days; rotating a PAT or authorizing an additional device preserves an existing
valid bound lease and its queue, even if the new enrollment never registers.
Only genuinely unbound or already-expired grants use the five-minute enrollment
window. Without registration refresh, credentials are erased at lease expiry. An upstream 401
immediately erases the user's grant and disables bindings. A 403 on one
workspace suppresses that workspace without assuming the entire PAT is invalid.
To rotate a PAT, enter a new dedicated PAT in the app, then revoke the old PAT
in Multica. To stop all relay access, revoke the PAT in Multica (even while the
phone is offline) and stop the relay. The worker checks identity before sends.

Tombstones retain only installation ID, capability hash and generation, so an
old registration cannot resurrect a binding. They are not time-pruned: removing
one forfeits protection against arbitrarily delayed registration. Protect
against authenticated/anonymous storage abuse with the supplied proxy limits,
restricted enrollment/network access and volume monitoring. First-registration
tombstones require an authenticated short-lived HMAC ticket.

## Independent setup (operator example, not an instruction to deploy)

Runtime: Linux, Python 3.10–3.12, SQLite local disk, one process/replica. Python
3.10 is used by local tests; CI covers 3.10 and 3.12. Install dependencies from
this directory, independently of the monorepo:

```bash
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
python -m unittest -v
```

For an **approved test environment**, copy `.env.example` to a protected `.env`.
Generate a unique key with `python -c 'import os,base64; print(base64.b64encode(os.urandom(32)).decode())'`
and a stable UUID with `python -c 'import uuid; print(uuid.uuid4())'`. Do not
change that backend UUID while retaining registrations. Use a different UUID/key
for another deployment. Keep the key in the secret manager separately from the
DB; AES-GCM is not protection against compromise of the running host.

Enable the FCM HTTP v1 API in an approved Firebase project and grant the relay
identity `cloudmessaging.messages.create`. Prefer workload identity/ADC. For a
file-based test credential, mount it read-only **only in the relay** and set
`GOOGLE_APPLICATION_CREDENTIALS`; never copy it into the build context/APK or
commit/upload it. `compose.yaml` consumes a reviewed **image digest** through
`RELAY_IMAGE` (no implicit local build). It shows that mount, a persistent named
state volume owned by UID/GID 10001, a non-root read-only container and a
localhost-only port. Follow [independent release and rollout](RELEASING.md) for
the isolated `push-relay-vX.Y.Z` tag, protected public Docker Hub/APK publishing, digest output,
configuration handoff, volume permissions and rollback. Only an authorized
operator starts the digest-pinned service; this change does not do so.
For non-container use, inject environment variables
with your supervisor/secret manager and run `python relay.py`. The app does not
automatically load `.env` outside Compose. Nginx terminates TLS and limits traffic.

Only one process may own the database: the entrypoint holds an exclusive OS file
lock for its lifetime. Do not run replicas on separate copies of the same DB
or on NFS; there is no distributed lease/claim protocol. Stop the service and
back up the state directory (including WAL, or use SQLite's backup API). Back up
the key separately, encrypt backups and apply a retention policy. For key
rotation in this first version, stop the service, revoke dedicated PATs, erase
the old DB/volume and re-enroll with a new key/backend UUID; there is no live
multi-key migration tool. Restoring an old DB can restore revoked state: revoke
PATs and re-enroll rather than trusting stale backups.

## Android configuration

For tag-built APKs, use the public repository variables, encrypted client/signing
secrets and artifact checks in [the release pairing table](RELEASING.md#pairing-handoff-to-the-operator).
Missing real origins/Firebase approval mean only a build template is ready, not
a matched test APK. Sending credentials stay exclusively on the relay.

See [Android setup](../apps/mobile/docs/android-task-push.md). In addition to a
matching Firebase Android **client** file, compile these non-secret values into
both the native APK metadata and JS bundle before prebuild/release:

```dotenv
EXPO_PUBLIC_PUSH_RELAY_URL=https://relay.example.com
EXPO_PUBLIC_PUSH_UPSTREAM_URL=https://multica.example.com
```

The APK refuses HTTP/credential-bearing/path/query/fragment relay URLs and will
not send a login bearer/PAT if its current backend differs from the compiled
upstream. Changing the pair requires prebuild and a new native APK, not only
an updated JS bundle; a mismatch fails closed in native code. Builds without this
pair still support login, Inbox and foreground sync, but not relay push. The Enable action explicitly explains PAT custody;
first use/rotation accepts a PAT in a masked, nonpersisted input. Android 13+
permission and notification-channel settings are still required.

## Operations and troubleshooting

- `GET http://127.0.0.1:8088/healthz` from the host: inspect `ok`,
  `last_upstream_success`, `failures`, `pending`. Liveness is not a real FCM test.
  Keep this endpoint internal. Monitor last-success age, not just HTTP 200.
- Inspect aggregate states only: `SELECT state, count(*), min(due) FROM delivery GROUP BY state;`.
  Do not dump rows, credential ciphertext, IDs, payloads or environment to logs.
  No user-facing debug endpoint exposes mappings or tokens.
- `server_disabled`: authorize a user PAT; pending grants expire after five
  minutes without registration. `mismatch`: align Firebase project, application
  ID and stable backend UUID. No trusted relay / error: rebuild with the correct
  pair and check TLS/DNS/network/PAT expiry.
- Failures with no scan success: verify the exact existing API/WS contract and
  fixed upstream reachability. Check private-DNS policy before enabling the
  explicit private opt-in; never weaken it for request-supplied origins.
- Pending queue: inspect age/outcomes, FCM API permissions/ADC, outbound access
  and provider quotas. A dead worker eventually makes health return 503.
- `sent` means **FCM accepted**, not native receipt or display. Check Google Play
  services, notification permission/channel, DND, Doze, OEM background settings,
  binding generation and the short expiry. No GMS devices have no push channel
  in this version; use foreground sync/Inbox.
- Ordinary process reclamation/swiping away is different from **force-stop**.
  Android force-stop blocks the receive path until the user opens the app.
  High-priority data-only FCM can also be delayed/deprioritized by Google/OEMs.

## Compatibility and verification boundary

The existing API/WS contract was inspected against upstream
`multica-ai/multica main@e0276253232aa3b52ff661fa1ab50aac8b6c3f25`.
The Android adaptation is based on `yongman/multica android@4b5a9748b`
(Expo 57 / React Native 0.86 / Firebase Android BoM 35.2.0). In particular:
`/api/me`, `/api/workspaces`, source `X-Workspace-ID`, `/api/inbox/`,
`/api/notification-preferences`, `/api/issues/{id}`, Chat sessions and cursor
messages, WS auth/auth_ack and both named event types must exist. **No
`/api/mobile-push/*` endpoint is required or called.** Older live deployments
must be checked explicitly; their production SHA is unknown.

`test_relay.py` runs real local HTTP/WS servers implementing those existing
contracts, with a fake FCM boundary. It covers authorization/isolation,
whole-second initial snapshots (historical, concurrent and subsequent events),
both event paths and reconnect, pagination, persistent outbox/relay reopen,
dedupe, retries/expiry, preferences, access loss, invalid token,
revocation races/tickets, token ownership, encrypted storage, SSRF and target
resolution. Mobile tests cover schema/origin/session/resource-read/navigation
wiring. Chat fixtures distinguish detail access fields from list-only unread
projections, and cross-workspace resource-read tests exercise upstream slug
precedence. Native tests cover receive gates, persisted bindings and the production
relay transport over real loopback HTTPS with the resolved Android OkHttp version,
including every relay route and supported redirect status. Supplemental loopback
integration against the pinned unmodified upstream router/WS and disposable
PostgreSQL verifies both notification paths through a **test FCM receiver** and
authenticated target resolution, including the same-second boundary. That is
not a deployed upstream or real FCM send. JVM/Robolectric network tests are
**not instrumented APK or FCM/Android display acceptance**.

Before device acceptance, use only an approved test account/Firebase identity
and a GMS device. Record upstream SHA, APK version/signature, relay build,
provider message ID, native receipt/display and click outcome separately. Test
Issue + Chat, foreground/background/lockscreen/ordinary process reclaim,
permission/channel denial, read/mute/snooze, expired pointer, account/backend
switch, logout offline/online, PAT revocation and force-stop/reopen. Attach UI
screenshots (light/dark, keyboard/scroll) and native/click evidence. An accepted
provider request cannot substitute for any missing device evidence.
