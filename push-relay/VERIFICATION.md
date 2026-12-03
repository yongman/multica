# Local verification

## Public Docker Hub release configuration

Previous reviewed head: `9538c991687899035d3b2bf1e7ec1a085c278bc4`.
The independent relay publisher now logs into `docker.io` using protected
`push-release` environment secrets, with `contents: read` only. Its explicit
repository variable normalizes to `docker.io/<namespace>/<repository>` and must
use the publishing account's namespace. Missing/invalid repository or credentials
fail before Git fetch/login without credential output. Tag/repository/ancestry,
opt-in, multi-platform builds and digest handoff retain their previous gates.
No notification runtime, native module, Dockerfile, APK verifier or `server/`
implementation changed in this increment.

| Check | Result / boundary |
| --- | --- |
| Python 3.10 / 3.12 | **32/32 each**: all 23 notification-runtime regressions plus nine release tests. Disposable Git remotes cover normalization, CLI metadata/output, malformed/foreign destinations, missing credentials, redacted errors/no output on failure, event/tag/ancestry guards. No registry request or real credential. |
| Release contracts | **44/44, zero skipped** with `ANDROID_HOME=/opt/android MULTICA_TEST_ANDROID_TOOLS=1 node --test scripts/push-release.test.mjs apps/mobile/scripts/android-release.test.mjs apps/mobile/scripts/android-artifact.integration.test.mjs`. Includes read-only GitHub permissions, Docker Hub login/input wiring, isolated triggers, multi-platform/digest outputs and retained signed synthetic APK rerun coverage. |
| Repository scripts | `corepack pnpm test:scripts`: **187/188**. The unchanged migration fixture expects `git merge-tree --write-tree`, unsupported by local Git 2.34.1 (exit 128). The suite is not reported as all green. |
| Workflow / shell / Compose | Actionlint on the three release/relay workflows (existing custom runner label declared locally), `bash -n` on the APK publisher and runbook snippets, standalone Compose v2 configuration with synthetic environment, and `git diff --check` passed. Configuration validation does not start a container or publish an image. |

Use the repository's pinned package manager through `corepack pnpm`; the default
PATH pnpm 8 cannot read this lockfile. Dependencies were installed with frozen
lockfile/ignored scripts using pnpm 10.28.2 without changing the lockfile.
No repeated mobile/native/UI build was needed for this publishing-only increment;
the retained runtime evidence below describes its own earlier verification.

The runbook requires Docker Hub **Public** visibility confirmation and an
anonymous digest pull before deployment; it supports the approved AMD64
`webserver` host's standalone `/usr/local/bin/docker-compose` v2.24.7 as well as
`docker compose`. No Docker Hub repository/visibility/secrets were configured,
real tag pushed, image published, PR merged or service deployed during development.
The target account/repository and protected publishing credentials remain operator
inputs. Remote digest/provenance/SBOM, ARM64 runtime and the real APK/FCM/GMS/UI
matrix remain separate release/operations/testing checks.

## APK release rerun repair

Previous reviewed head: `469ebb4bcf321ee2ffcd7ef799cc20e9c3da995a`.
The publisher now downloads existing assets and uses the same actual-APK verifier
as fresh publication/building. It checks each artifact's own checksum/sidecar,
Android signature, application/version/ABI, native origins and Firebase resource.
The build embeds a non-secret source/config record inside the signature-covered
APK, so the publisher does not establish source/configuration from a mutable
sidecar alone. Existing failures leave assets unchanged and require a new reviewed
version; failed lookups cannot be mistaken for a confirmed absent release.

| Check | Result / boundary |
| --- | --- |
| SDK-backed publisher regressions | **34/34 Node tests** (one group + 33 cases) using actual Android resource compilation, `apksigner` signing/verification, disposable local keys/Git and fake `gh`. Covers fresh publish, matching rerun with different rebuild bytes, sidecar/source/config mismatches, forged approved sidecars over actual wrong source/API/origins/project/application/version/code/ABI/certificate, self-consistent hashes on an unsigned APK, corrupt hashes/JSON, missing/unreadable assets, invalid/draft/duplicate release metadata and ambiguous/API failures. Snapshots and command logs assert no remote writes and download-directory cleanup on all existing-release paths. Synthetic JS/native placeholders are not a usable client or device evidence. |
| Complete release contracts | **44/44 passed**: SDK-backed 34 + five preflight/parser tests + five workflow invariants. PR relay CI provisions the SDK and requires `MULTICA_TEST_ANDROID_TOOLS=1`; ordinary mobile commands explicitly skip that group without opt-in. |
| Original reproduction | Preserved old-head exit 0 without download. Unchanged supplied harness now exits 1 after attempting the download; its fake downloader does not materialize files, correctly producing an unreadable-assets rejection. A minimally adapted downloader materializes the old sidecar and explicitly confirms old-origin rejection, exit 1 and no create. The formal SDK suite separately verifies complete downloaded signed artifacts, not just that rejection. No real GitHub release was used. |
| Relay regressions | Python 3.10 / 3.12: **28/28 each**, including all 23 notification runtime regressions. Runtime/Dockerfile unchanged. |
| Mobile regressions | Typecheck/lint passed; **90 files / 1006 Vitest tests**, iOS wrapper and **39/39 Node tests** with SDK opt-in passed. |
| Workflow/shell | Actionlint on all three affected release/relay workflows passed with the existing custom runner label declared locally; `bash -n` and `git diff --check` passed. |
| Repository script suite | **187/188 passed**; sole unchanged migration-number fixture still returns 128 because Git 2.34.1 lacks `merge-tree --write-tree`. Not reported green. |

No authorized release signing material, Firebase sending identity or real-origin
client configuration was obtained. The local fixture keys are disposable and
removed. No usable/matched release APK, actual GitHub publication, image push,
remote multiarch digest, ARM64 runtime, deployment, real FCM or device/UI test is
claimed. No original `server/`, database/API, relay runtime or native push-module
change. Required review/CI and all protected environment/tag/opt-in/package/pull/
approved-host/Firebase gates in `RELEASING.md` remain release-owner obligations;
this developer handoff does not independently close the review finding.

## Prior independent release automation increment (retained)

The relay runtime, Dockerfile, native transport and notification behavior are
unchanged from the snapshot repair below. This increment adds isolated tag/CD,
digest-pinned Compose and matched-APK configuration checks; it does not publish,
deploy, sign a real APK or establish device acceptance.

| Check | Result / evidence boundary |
| --- | --- |
| Relay suite, Python 3.10 / 3.12 | **28/28 each**: original 23 runtime tests retained plus 5 release-validator tests using disposable local Git remotes. Refuses untrusted events/forks, missing opt-in, invalid tags, wrong checkout, moved/deleted tags and off-android commits. |
| Release/APK contract tests | **10/10**: 4 actual workflow configuration invariants + 6 Android build/release tests. Isolated tags select only relay and APK, never backend/web/collab publishers. Confirms permissions/protected environment, no PR login/push, paired inputs, native metadata parser, source/project/origin sidecar checks and existing publish CLI through a fake `gh` with a non-installable fixture. No real GitHub release is created by tests. |
| Workflow/shell validation | `actionlint` passed on all 3 touched workflows with the existing custom self-hosted runner label declared locally; `bash -n` passed. |
| Docker / actual Compose | Local **linux/amd64** build passed using the unchanged Dockerfile. Disposable synthetic-credential run passed health before/after same-volume restart, UID/GID 10001 state ownership, non-root/read-only rootfs and loopback binding. Test container/network/volume removed. No upstream or Google FCM requests. |
| Native manifest verifier | Passed against an actual `aapt dump xmltree` of previously compiled release resources with synthetic relay/upstream origins. This checks the parser against Android tooling, not a newly signed/matched APK. |
| Mobile checks | Typecheck/lint passed; **90 files / 1006 Vitest tests**, iOS wrapper and **6 Android release-script tests** passed. No UI/native runtime changes. |
| Repository script suite | **186/187 passed**. The existing migration-number fixture still exits 128 on Git 2.34.1 because `merge-tree --write-tree` is unsupported; no migration/backend changes. New release invariants pass. |
| Diff boundary | `git diff --check` passed; no `server/` change. |

The protected multi-platform publish path (AMD64 + ARM64), remote registry digest /
provenance / SBOM, environment approvals and release asset upload were **not
executed** during that earlier increment. ARM64 runtime was not tested. No
actual-origin matched APK or real Firebase sender/device result was claimed.
The current Docker Hub public-image policy and deployment prerequisites above
supersede the earlier registry proposal; see [release handoff](RELEASING.md).

## Prior snapshot repair verification (retained)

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
