# Local verification

Results after the Chat contract, source-workspace, native relay transport and
multi-device enrollment updates. Original Android baseline: `4b5a9748b`;
inspected upstream contract: `e0276253232aa3b52ff661fa1ab50aac8b6c3f25`.
No `server/` changes. This records implementation checks, not independent
review acceptance, device delivery or production readiness.

| Check | Result / evidence boundary |
| --- | --- |
| `python -m unittest -v` in `push-relay/` (Python 3.10) | **17 passed**. Real loopback HTTP/WS contract substitutes, SQLite reopen and fake FCM boundary. Chat detail now uses the original upstream's false/zero/null unread projections; current unread state comes from the list. |
| Independent supplied relay regressions | **2 passed**, rerun unchanged after the fixes; both had failed before changes. Covers Chat detail/list contract and another device's incomplete enrollment. |
| Independent supplied mobile cross-workspace regressions | **Issue and Chat both passed**, rerun unchanged; both had failed before changes. Uses the real API helper and upstream slug-over-ID precedence. The temporary test copy was removed; canonical coverage is in `data/api.test.ts`. |
| `pip check` | Passed with pinned relay requirements. |
| `pnpm --filter @multica/mobile typecheck` / `lint` | Both passed. |
| `pnpm --filter @multica/mobile test` | **90 files / 1006 Vitest tests passed**; iOS wrapper tests and 3 Android release-script tests passed. JS native/network/navigation boundaries are controlled substitutes. |
| `:task-push:testReleaseUnitTest` | **12 passed**: 7 existing receive/binding/state tests plus 5 production-transport tests. Actual loopback TLS/HTTP requests run through `RelayTransport` and OkHttp, not mocked fetch/XHR. JVM/Robolectric, not an instrumented APK. |
| Native transport matrix | Every authorize/config/register/resolve/revoke route succeeds at its pinned HTTPS origin; the 5 routes × 5 redirect statuses (301/302/303/307/308), same-origin/scheme-changing redirects and invalid origin/method/path/backend inputs enforce native policy. Only the configured origin receives requests. Revocation has no bearer; cookies are absent. |
| Native dependency resolution | `:app:dependencyInsight --configuration releaseRuntimeClasspath --dependency okhttp` resolves **OkHttp 4.9.2**, matching the production transport and TLS test dependency. No application-wide React Native client change. |
| `expo prebuild -p android --no-install` | Passed with synthetic HTTPS relay/upstream origins. Both values were checked in generated and merged release application metadata. No Firebase sender/client secret used. Generated projects are not committed. |
| `:app:compileReleaseKotlin -PreactNativeArchitectures=arm64-v8a` | Passed with the release JS bundle and native module. No signing, APK install or release. |
| Native CI wiring | Existing Android verification now runs `:task-push:testReleaseUnitTest` before assembling Release. No CI result is implied by local checks. |
| `git diff --check` | Passed. |
| Repository `pnpm test:scripts` | **182/183 passed** on rerun. The unchanged migration-number fixture uses `git merge-tree --write-tree`, unsupported by local Git 2.34.1; fixture exits 128. No backend/migration changes included. |

## Regression ownership

- `test_relay.py`: list/detail Chat differences, successful unread delivery,
  subsequent read/access loss, incomplete second enrollment, PAT rotation,
  queue/baseline/lease retention, new/expired unbound timeout and last-device
  revocation, alongside the original recovery/isolation/queue cases.
- `data/api.test.ts`: two target types with another active workspace and the
  original resolver precedence; explicit source identity, unchanged global
  workspace, denied/missing resource behavior. `session.test.ts` verifies denied
  Issue/Chat taps are discarded safely before navigation.
- `RelayTransport.kt` / `RelayTransportTest.kt`: the same native request class
  called by `TaskPushModule.relayRequest`; APK application metadata pins,
  route/method/auth policy, bounded cookie-free HTTPS and native network matrix.
  Test TLS trusts an ephemeral local certificate only in the test fixture;
  production uses normal platform TLS validation.
- `app.config.test.ts` and prebuild/merged-manifest checks: native pair creation,
  invalid configuration rejection, and metadata consumed by the Android module.
  Changing that pair requires a new native build, not a JS-only update.
- `relay-client.test.ts` / `session.test.ts`: all relay operations including
  offline revoke go through the native module, no JS fetch fallback, session
  changes, status/schema failures, and retention of unsuccessful revocations.

## Not verified / required before device acceptance

- **Live unmodified Multica deployment:** no approved test account supplied;
  deployed upstream SHA is unknown. Local HTTP/WS fixtures are contract tests.
- **Real FCM:** no approved test Firebase sender/client configuration supplied;
  no real message sent. Provider acceptance is not native receipt/display.
- **Instrumented APK / GMS device / rendering / click:** no connected device or
  configured AVD. JVM native HTTPS tests exercise actual networking but do not
  establish on-device trust/network-stack behavior, cold-start navigation,
  foreground/background/lockscreen/ordinary process reclaim, permission/OEM/Doze,
  account/backend/access transitions or light/dark/keyboard/scroll screenshots.
- **Deployment / production readiness:** not performed or claimed. Independent
  re-review, authorized live integration/device tests and deployment approval
  remain separate. Keep the PR Draft until the required acceptance evidence.

Follow the approved-test matrix in `README.md`; include two users/workspaces,
both Issue and independent Chat, offline logout, backend/account changes,
revoked PAT/access, expired targets, force-stop/reopen, and separate provider,
native receipt, display and navigation evidence.
