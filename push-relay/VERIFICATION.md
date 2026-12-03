# Local verification

Results after the whole-second initial-snapshot update, retaining the Chat
contract, source-workspace, native transport and multi-device lease regressions.
Previous reviewed head: `6bdc835c7b6c8df4bace37ff733dc62e69f6dd69`;
Android baseline: `4b5a9748b`; unmodified upstream actually executed:
`e0276253232aa3b52ff661fa1ab50aac8b6c3f25`.
No `server/` changes. These are developer checks, not independent acceptance,
device delivery or production readiness.

| Check | Result / evidence boundary |
| --- | --- |
| `python -m unittest -v` in `push-relay/` | **23 passed** on Python **3.10 and 3.12**. Real loopback HTTP/WS contract fixtures, SQLite reopen and test FCM boundary. Five deterministic whole-second regressions plus one initialized-path isolation test were added; original 17 retained. |
| Unmodified upstream integration | Pinned original Go router, WS, notification listeners and Chat task-completion path, Go 1.26.9 and disposable PostgreSQL 16 with original migrations, loaded through a test-only overlay. No backend source edits or live model calls. **10 original upstream tests + 1 integration test passed per run**. Real loopback HTTP/WS; only FCM replaced by a test receiver. |
| Original boundary reproductions | Preserved failures at the previous reviewed head for **both Issue and standalone Chat**. After the fix, original unmodified harness passed **2 runs per mode**, plus the ordinary cross-second control. REST times remain whole seconds and precede the precise baseline by tens of milliseconds in these successful runs: new identities enqueue, reach the test FCM receiver and resolve with current authentication. This is not real FCM accepted. |
| Original relay regressions | **2 passed**, unchanged supplied regressions for Chat list/detail and incomplete second-device enrollment. Canonical tests remain in `test_relay.py`. |
| Original cross-workspace regressions | **2 passed**, unchanged supplied Issue/Chat tests with the real API helper and slug-over-ID resolver precedence. Temporary copy removed; canonical tests remain in `data/api.test.ts`. |
| Dependencies | Python 3.10 `pip check` and Python 3.12 `uv pip check` passed with pinned relay requirements. |
| Mobile typecheck / lint | Both passed. |
| Mobile test suite | **90 files / 1006 Vitest tests passed**; iOS wrapper and 3 Android release-script tests passed. JS network/navigation boundaries are substitutes. |
| Native regression rerun | **12 passed**, forcibly rerun with `:task-push:testReleaseUnitTest --rerun-tasks`: 7 receive/binding/state and 5 production transport tests. Actual loopback TLS/HTTP through Kotlin `RelayTransport` and **OkHttp 4.9.2**, not mocked fetch/XHR. JVM/Robolectric, not instrumented APK. |
| Native policy / manifest | All 5 relay routes × 5 redirect statuses and normal/auth/anonymous-revoke/invalid-input cases retained. `:app:processReleaseMainManifest` and app runtime dependency resolution rerun successfully; synthetic compiled origins retained. No sender/client secret used. |
| Release build | Release Kotlin/JS bundle compilation passed at the previous reviewed head. No implementation under `apps/mobile/` changed in this update; only its technical guide. No signing/install/release performed. |
| `git diff --check` | Passed; no upstream API/database/migration change. |

The additional integration and unchanged supplied reproductions use external QA
harnesses; raw before/after results and executable harnesses are in the private
handoff evidence, not embedded in this public repository. The canonical boundary
coverage below is committed and runs in the normal relay test suite/CI.

## Deterministic snapshot regressions

All five tests use whole-second RFC3339 source strings and a controlled clock
with a `.25` second fraction (one advances discovery by two seconds). They do
not simulate a higher-precision upstream:

- `test_whole_second_snapshot_new_events_reconnect_and_reopen`: same-second
  historical unread Issue/Chat suppressed; subsequent same-second IDs sent;
  duplicate WS and REST observations, offline same-second additions/reconnect,
  cross-second new items, pending queue across new Relay/SQLite instances,
  stable delivery IDs and authenticated resolution with no duplicate send.
- `test_live_events_during_initial_snapshot_override_only_their_identities`:
  real worker/socket startup authenticates before the first REST snapshot;
  concurrent same-second Issue/Chat IDs are included in the initial REST result
  as well as buffered live frames. Only those new identities send, not the
  same-second historical identities alongside them.
- `test_live_identity_survives_incomplete_snapshot_and_sqlite_reopen`: a Chat
  list failure after the Inbox fetch cannot commit a partial snapshot; observed
  source identities survive a full relay/store reopen and win over historical
  classification on retry. Unrelated history stays suppressed.
- `test_observed_live_ids_before_workspace_snapshot_keep_their_ttl`: delayed
  workspace discovery crosses a second boundary before the initial snapshot;
  only the observed live IDs may bypass that baseline cutoff, still within
  source TTL and normal REST checks. Unobserved older history stays excluded.
- `test_read_boundary_history_and_expired_snapshot_do_not_replay`: read Inbox
  and read-session Chat history remain suppressed when a new reply changes
  unread projections; snapshot/live metadata cleanup does not reinitialize the
  baseline or replay expired sources.

The precise start timestamp is retained, with a whole-second query boundary
and a durable identity snapshot. Snapshot completion is atomic with historical
IDs; authenticated live identities can override only their own ambiguous
classification. Source-ID dedupe and all per-device outbox rows still commit
atomically; provider acceptance remains outside the SQLite transaction.
The first snapshot is not transactional with the upstream: lost/unobserved live
identities already included in the initial view cannot be distinguished from
history and are conservatively suppressed. See `README.md` for initial API
visibility, list/page, source TTL and source-only eligibility limitations.

`test_initialized_inbox_is_not_blocked_by_chat_scan_failure` additionally
preserves independent Issue progress when Chat scanning fails after baseline
completion. Only the initial snapshot needs both paths before committing its
completion marker; ordinary per-source outbox commits remain independent.

## Retained regression ownership

- `test_relay.py`: Chat detail versus list unread projections, read/access loss,
  multi-device PAT rotation and incomplete enrollment with lease/queue/baseline
  retention, unbound timeout and last-device revocation; original isolation,
  recovery, expiry, retries, crypto and origin checks.
- `data/api.test.ts` / `session.test.ts`: source workspace without a competing
  active slug, unchanged global workspace, denied/missing Issue/Chat targets,
  session changes and offline revocation retention.
- `RelayTransportTest.kt`: production Kotlin path, APK metadata pins and native
  HTTPS policy. Test TLS trusts a temporary local certificate only in fixtures;
  production uses normal platform TLS validation. No native transport change.

## Not verified / required before device acceptance

- **Approved deployed upstream:** the local pinned router/DB integration is
  now verified, but no approved remote test instance/account or actual deployed
  SHA was supplied. Do not conflate local integration with production access.
- **Real FCM:** no approved test sender/client pair; no real message sent.
  The FCM test receiver is neither Google acceptance nor Android receipt.
- **Instrumented APK / GMS device / UI:** no connected device or configured AVD.
  JVM native HTTPS evidence does not establish device trust/network-stack,
  foreground/background/lockscreen/process-reclaim behavior, cold/warm clicks,
  account/backend/access transitions, OEM/Doze, or light/dark/keyboard/scroll UI.
- **Independent review, QA retest, deployment:** remain separate from this
  developer handoff. Keep the PR Draft; no merge, deployment, parent completion
  or production readiness is claimed.

Before device acceptance follow the approved-test matrix in `README.md`,
including two users/workspaces, both notification types, offline logout,
backend/account changes, revoked PAT/access, expired targets and force-stop /
manual reopen. Record provider acceptance, native receipt, display and
navigation separately, with approved synthetic-content screenshots.
