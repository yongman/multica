# Local verification

Baseline: Android `4b5a9748b`; existing upstream contract inspected at
`e0276253232aa3b52ff661fa1ab50aac8b6c3f25`. No `server/` changes.

| Check | Result / evidence boundary |
| --- | --- |
| `python -m unittest -v` in `push-relay/` (Python 3.10) | 14 passed. Real loopback HTTP/WS contract substitutes, SQLite reopen and fake FCM sender. Both Issue and Chat pointers resolve with current-user/device authentication. |
| `pip check` in relay environment | Passed with pinned requirements. |
| `pnpm --filter @multica/mobile typecheck` | Passed. |
| `pnpm --filter @multica/mobile lint` | Passed. |
| `pnpm --filter @multica/mobile test` | 90 files / 992 Vitest tests passed; iOS wrapper tests and 3 Android release-script tests passed. Native APIs and navigation are controlled substitutes in JS tests. |
| `expo prebuild -p android --no-install` | Passed without Firebase client configuration; generated projects are not committed. |
| `:task-push:testReleaseUnitTest` | 7 Robolectric/JUnit tests passed: binding/expiry/dedupe, offline retirement, token rotation, pending taps and explicit persistent opt-out. Not an instrumented device test. |
| `:app:compileReleaseKotlin -PreactNativeArchitectures=arm64-v8a` | Passed, including the embedded release JS bundle. No signing, install or APK release was performed. Initial missing generated Mermaid runtime was resolved with the existing mobile postinstall script. |
| Compose example validation | `docker compose ... config --quiet` passed with the placeholder example environment. No container/service deployed. |
| `git diff --check` | Passed. |
| Repository `pnpm test:scripts` | 182/183 passed. The unrelated migration-number fixture uses `git merge-tree --write-tree`, unsupported by local Git 2.34.1; its fixture exits 128. No migration/backend changes are included. |

## What the integration tests establish

- Human current bearer and PAT must identify the same user; task/daemon tokens
  are refused, and wrong Firebase/backend configuration cannot register.
- Auth first frame, `auth_ack`, both named WS event paths, reconnect + periodic
  REST recovery, first baseline, Chat cursor parameter contract and dedupe.
- Durable outbox reopen, six-attempt retry ceiling/backoff, source TTL/expired
  resolution, explicit invalid-token handling, fresh reads/preferences/access
  checks at dispatch and click time.
- Account/device/generation/capability isolation; logout and revoke-before-bind;
  short-lived revocation ticket; token ownership; encrypted credentials/tokens
  and row-specific AEAD protection; fixed-origin/SSRF and arbitrary-target checks.
- Mobile Issue navigation and source-workspace Chat-list fallback occur only
  after current-session target resolution and fresh original-resource reads;
  temporary failures retain taps and retired/inaccessible targets do not navigate.

## Not verified / required before device acceptance

- **Live unmodified Multica deployment:** no authorized test account was supplied;
  the deployed upstream SHA is unknown. Compatibility is demonstrated against
  HTTP/WS contract substitutes, not a live integration.
- **Real FCM:** no approved test Firebase sender/client configuration was supplied;
  no real message was sent. Provider acceptance and delivery are separate claims.
- **GMS device / native rendering / click:** no connected device or configured AVD
  was available. Foreground/background/lockscreen/ordinary process reclaim,
  permission/OEM/Doze behavior, keyboard/scroll/light/dark screenshots, cold
  start and actual click navigation remain unverified.
- **Deployment / production readiness:** not performed or claimed. The container
  build and Python 3.12 execution are left to CI/operator verification. Real
  credentials, rollout, operations approval and a device test matrix are separate.

Follow the approved-test matrix in `README.md`. In particular, verify both
Issue and independent Chat, two users/workspaces, a backend switch, offline
logout, revoked PAT/access, stale pointers, force-stop/reopen and absence of
business data/credentials in captured FCM payloads. Do not equate a test double,
Kotlin compilation, or FCM `sent` state with a displayed device notification.
