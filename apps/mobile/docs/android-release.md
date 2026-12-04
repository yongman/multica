# Android builds

The Android client shares the React Native screens, API client and realtime
subscriptions with iOS. It connects to the public production backend by default.
It does not run agents on the phone. Optional Firebase task push requires a
configured APK, independent trusted relay and available Google services; see
[Android task push](android-task-push.md). Builds without Firebase configuration
keep the inbox and foreground reconnect/refresh behavior.

## Prerequisites

- Node.js 22+ and the repository's pinned pnpm (`corepack pnpm --version`).
- JDK 17, with `JAVA_HOME` set.
- Android SDK, with `ANDROID_HOME` set: platform 36, build-tools 36.0.0,
  NDK 27.1.12297006 and CMake 3.22.1.
- Linux or macOS, `unzip`, and disk space for native dependencies.
- A release keystore, alias and password file stored outside this repository.

Install JS dependencies from the repository root:

```bash
pnpm install --frozen-lockfile
```

For Debug development, configure `.env.development.local` inside `apps/mobile`
using `.env.example`, then run `pnpm -C apps/mobile android`.
Release builds regenerate the ignored `android/` directory before Gradle.
Keep native changes in `app.config.ts` and config plugins.
The Android plugin keeps fbjni aligned with React Native's C++ runtime; Shiki's
dynamic native dependency must not upgrade that ABI independently.

## Signing

Use the existing authorized release key when available. For a personal install
without one, create a dedicated key outside Git. On Linux/macOS:

```bash
umask 077
mkdir -p "$HOME/.local/share/multica/android-signing"
chmod 700 "$HOME/.local/share/multica/android-signing"
openssl rand -base64 48 > "$HOME/.local/share/multica/android-signing/password"
keytool -genkeypair -storetype PKCS12 -keyalg RSA -keysize 4096 -validity 10000 \
  -alias multica-release -dname "CN=Multica Local Release" \
  -keystore "$HOME/.local/share/multica/android-signing/release.p12" \
  -storepass:file "$HOME/.local/share/multica/android-signing/password"
```

Run key generation only once. Keep the key and password in protected persistent
storage, with an encrypted backup under the signing owner's control. Losing the
key prevents updates over this application ID. A personal key is not the
publisher's official signing identity. Never upload keys or passwords to Git,
issue attachments or logs.

Set paths in your shell; these variables contain paths, not passwords:

```bash
export MULTICA_ANDROID_KEYSTORE="$HOME/.local/share/multica/android-signing/release.p12"
export MULTICA_ANDROID_STORE_PASSWORD_FILE="$HOME/.local/share/multica/android-signing/password"
export MULTICA_ANDROID_KEY_ALIAS=multica-release
# If the key password differs:
# export MULTICA_ANDROID_KEY_PASSWORD_FILE=/protected/path/key-password
pnpm -C apps/mobile android:release
```

The config plugin disables Expo's debug signing for Release. The build script
aligns the unsigned APK for 16 KB pages, signs it with `apksigner`, verifies
signature/alignment, rejects debug certificates and debuggable apps, and checks
that the JS bundle is embedded. Metro is unnecessary for this APK.

The APK and JSON/SHA-256/signature sidecars are in
`apps/mobile/dist/android/production/`. JSON records the source commit/dirty flag,
endpoints, compiled relay/upstream pair, Firebase client project, app ID, version,
minimum/target SDK, ABIs, SHA-256 and certificate digest. When a relay pair is
configured, the build checks actual APK manifest metadata, not just the sidecar.
It also embeds a non-secret `assets/multica-release.json` source/configuration
record before signing so the publisher can verify provenance inside the actual
signature-covered APK. Build from a clean committed checkout for a handoff.

## Variants and private backends

| Command (inside `apps/mobile`) | Environment files, in precedence order | Default application ID |
| --- | --- | --- |
| `pnpm android:release` | `.env.production.local`, `.env.production` | `ai.multica.mobile` |
| `pnpm android:release:staging` | `.env.staging` | `ai.multica.mobile.staging` |
| `pnpm android:release:dev` | `.env.development.local` | `ai.multica.mobile.dev` |

Exported variables take precedence over files. The release script disables Expo's
automatic dotenv loading so staging cannot acquire production endpoints during
Gradle bundling. Minimum Android version: 7.0 (API 24). Default ABIs: `arm64-v8a`
and `x86_64`. Override `MULTICA_ANDROID_ABIS` for other React Native architectures.

For self-hosting, open **Server settings** on the login page or in Settings.
Save API URL and Web URL independently; no rebuild is required. Both persist
across restarts. **Restore Cloud defaults**, then Save, returns to Cloud.
Custom ports and proxy prefixes are retained (API `https://host:8443/backend`,
Web `https://host:8443/app`). The API field is a backend root: a trailing `/api`
is removed because request paths add it. Auth and WS use `/auth` and `/ws` under
the same root. The distributed APK requires HTTPS and device-trusted certificates;
it never bypasses TLS. Changing either URL clears the old session, workspace,
query caches and drafts before the new instance can receive requests.

Environment variables only choose the initial install defaults; saved runtime
settings take precedence. `localhost` refers to the phone. Test infrastructure
must provide a device-reachable HTTPS endpoint; do not enable global cleartext
or disable TLS verification to reach an isolated HTTP-only backend.

Application ID overrides: `EXPO_ANDROID_PACKAGE_PROD`,
`EXPO_ANDROID_PACKAGE_STAGING`, `EXPO_ANDROID_PACKAGE_DEV`.
Increase `EXPO_ANDROID_VERSION_CODE` for each distributed update. Keep the
application ID and signing key stable:

```bash
pnpm -C apps/mobile android:release
adb install -r apps/mobile/dist/android/production/multica-0.9.15-9016.apk
```

## Publish an ARM64 APK from a Git tag

The **Android APK Release** workflow builds the commit pointed to by the pushed
tag: either normal `vX.Y.Z` or isolated **`push-relay-vX.Y.Z`**. For a push-only
release, use only the isolated namespace: a normal tag also triggers backend/
web/collab image publishing in the general Release workflow. The isolated tag
publishes only the relay image and matching APK. Follow the
[protected relay release runbook](../../../push-relay/RELEASING.md) first;
maintainers must approve/provision its `push-release` environment, tag rules,
package policy and explicit `PUSH_RELEASE_ENABLED=true` opt-in. The build and
publisher use that environment and refuse missing opt-in. Do not treat an
auto-created environment as protection.

The tagged commit must already be in `origin/android` history and contain
`.github/workflows/android-apk-release.yml`, including for the first release.
Use a new tag name. Check the repository's existing tags before choosing one
because tags are shared across branches and both namespaces share Android's
versionCode sequence.

The workflow uses the repository's Linux x64 self-hosted runner with the
`multica-android-cd` label. Keep that runner online before pushing a release tag.

Enable Actions on the fork and limit creation and updates of `v*` tags to
trusted release maintainers. The workflow validates the tag and its `android`
ancestry before building, uploading, and publishing. The self-hosted build has
read-only repository access; a separate GitHub-hosted job publishes on forks
with `contents: write`. The canonical repository's general Release workflow
retains ownership of its GitHub Releases.

### Configure release signing and Firebase

Have the configuration owner supply these existing GitHub Actions secrets
through the approved protected release configuration before pushing the tag.
Do not paste their contents into an issue or release log.

| Secret | Value |
| --- | --- |
| `MULTICA_ANDROID_KEYSTORE_BASE64` | Existing JKS or PKCS#12 keystore, encoded as one line with `base64 -w0` |
| `MULTICA_ANDROID_STORE_PASSWORD` | Keystore password |
| `MULTICA_ANDROID_KEY_ALIAS` | Alias of the release key inside the keystore |
| `MULTICA_ANDROID_KEY_PASSWORD` | Key password, only if it differs from the store password |
| `MULTICA_ANDROID_GOOGLE_SERVICES_JSON` | Contents of the Firebase Android `google-services.json` for `ai.multica.mobile`. Do not use a service account key. |

Set the repository variable `MULTICA_ANDROID_FIREBASE_PROJECT_ID` to the
expected Firebase project ID. Tagged builds refuse missing or mismatched
configuration and verify that the APK embeds that project. Firebase sending
credentials belong **only on the independent relay**, not the original Multica
backend, GitHub Actions or the APK.

Set these additional **public repository variables** to the approved real
configuration (not synthetic test values):

| Variable | Value |
| --- | --- |
| `MULTICA_ANDROID_PUSH_RELAY_URL` | Phone-reachable HTTPS relay origin |
| `MULTICA_ANDROID_PUSH_UPSTREAM_URL` | Actual API HTTPS origin matching `RELAY_UPSTREAM`; also the APK's default API origin |
| `MULTICA_ANDROID_WEB_URL` | Corresponding HTTPS Web origin |

The workflow exports the pair for both prebuild/native metadata and the JS
bundle. Tagged builds fail without the pair or when the API origin differs;
they do not silently build a Firebase-only APK with push disabled. If approved
origins/client configuration are unavailable, report these missing inputs and
hand off the template rather than label an APK matched or testable.

Use the authorized key whose certificate matches the currently distributed
`ai.multica.mobile` APK. Get the certificate SHA-256 from that known APK with
`apksigner verify --print-certs <previous-release.apk>`. Confirm the selected
keystore alias has the same fingerprint with `keytool -list -v -keystore
<keystore> -alias <alias>`. Set the fingerprint as the Actions repository variable
`MULTICA_ANDROID_CERT_SHA256`. The signing files and passwords are never
included in the handoff artifact. The build writes signing files to a private
directory in runner temporary storage and removes them on exit.

### Choose and push the version

For `vX.Y.Z` or `push-relay-vX.Y.Z`, the APK `versionName` is `X.Y.Z` and its
`versionCode` is `1 + X × 1,000,000 + Y × 1,000 + Z`. The major component is
0–2099 and the minor and patch components are 0–999. Leading zeroes,
prerelease suffixes and build metadata are rejected. Choose a version greater than
the last distributed `versionCode` for this app and signer, including manual
releases. The workflow sets `EXPO_ANDROID_VERSION_NAME` and the existing
`EXPO_ANDROID_VERSION_CODE` for this production build.

**For relay-only publishing, substitute `push-relay-vX.Y.Z` in the tag commands
below; do not push a general tag.** See the independent runbook for the digest
artifact and matching source/pair checks.

Before tagging, update `apps/mobile/package.json` and the default Android
`versionCode` in `apps/mobile/app.config.ts` to match the planned release.

After the workflow commit has been pushed to `android`, fetch that branch and
tag the intended commit. For example, if `v0.1.7` is available and code 1008
is higher than the last distributed code:

```bash
git fetch origin android
git tag -a v0.1.7 origin/android -m 'Android APK v0.1.7'
git push origin refs/tags/v0.1.7
```

On a fork, the workflow publishes the APK, `.sha256` and `.json` sidecars to
**Releases → your tag** after verification. The same files are available for
three days under **Actions → Android APK Release → your run → Artifacts →
android-apk**. The JSON records the exact source commit, ABI, Android version,
signer, Firebase project and compiled relay/upstream origins. Compare its source
SHA with the relay's `relay-image.json` and its configuration with the approved
deployment before handoff. No real FCM/device result is implied by this match. Run
`sha256sum -c multica-0.1.7-1008.apk.sha256` to check the downloaded APK.

Retries never replace assets on a published release. The publisher downloads
and verifies the existing APK/JSON/checksum, including the actual APK signature,
compiled origins, Firebase project resource, application/version/ABI and embedded
source/configuration record. Only a matching existing set is accepted; byte
identity to the fresh rebuild is not required. Missing/unreadable assets or any
mismatch fail closed and require a **new reviewed version**, leaving the old
assets intact. A failed release lookup cannot silently fall through to creation.
Use a new reviewed patch tag for source or configuration corrections, including
origin/project changes; do not move a published tag. See
[retry verification](../../../push-relay/RELEASING.md#existing-apk-release-verification-on-retry).

## Verification

Run the mobile checks in `AGENTS.md`, then build Release. To run the canonical
publisher regressions with actual Android resource/signature tools and only
synthetic local APKs/Git/fake `gh`:

```bash
ANDROID_HOME=/path/to/android-sdk MULTICA_TEST_ANDROID_TOOLS=1 \
  node --test apps/mobile/scripts/android-artifact.integration.test.mjs
```

This requires platform 36/build-tools 36.0.0, JDK 17 and `unzip`; relay PR CI
provisions them and makes the test opt-in mandatory. Without opt-in the ordinary
mobile command reports this SDK-backed group skipped, not verified. The fixtures
are signature-valid containers with placeholder JS/native content, not usable
client builds or device acceptance.

Menus use `useActionSheet`
(native iOS, scrollable Android menu with Back/cancel). Icons retain SF Symbols
on iOS and use Ionicons on Android. Android pickers use full-height modal routes
with native close controls. OS photo/document pickers supply attachments without
broad media access; camera and microphone are disabled.
Android forms use keyboard-controller frame events to avoid covering focused
inputs in edge-to-edge windows; authentication forms also scroll on small screens.

Record the exact APK hash, commit, device, system version and network for:

- Install/cold start without Metro, login and session restoration.
- Workspace switch, task create/edit, comments/replies/reactions and attachments.
- Chat, inbox, run records, links, long-press, Back, keyboard and safe areas.
- Offline/online reconnect and background/foreground cache recovery.
- Long chat/task records with Markdown, code, images and arriving messages:
  scrolling, typing, navigation and reading-position preservation.

Use synthetic data or an explicitly authorized account. Compare with the browser
on the same physical phone/network/data when available. Record times, frame
traces and memory where measured; emulator timings do not establish phone
performance. List untested scenarios explicitly. Unit checks cannot prove native
rendering or account flows.
