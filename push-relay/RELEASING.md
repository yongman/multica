# Independent relay and Android releases

## Scope and prerequisites

Use the existing GitHub repository and Android signing pipeline, with a public
Docker Hub repository for the independent relay image. The isolated
entry point is an annotated **`push-relay-vX.Y.Z` tag** on a reviewed commit
already in `origin/android`. It automatically runs **Push Relay Release** and
**Android APK Release**, but does not match the general `v*.*.*` Release workflow.
Do not use a general `vX.Y.Z` tag just to release push: that workflow also publishes
backend/web/collab images. No workflow here deploys a service, changes DNS,
updates the upstream, migrates its database, or promotes GitHub Latest.
`scripts/push-release.test.mjs` evaluates the actual workflow tag filters to
check this isolation; validators additionally reject malformed/moved/deleted
and off-branch tags. Ancestry is not proof of code review: retain normal review,
required CI and release protection before tagging/approving a run.

Only `yongman/multica` can publish the relay workflow. Configure the explicitly
approved **public Docker Hub repository** using protected environment variable
`PUSH_RELAY_DOCKERHUB_REPO=<namespace>/<repository>` (the explicit
`docker.io/<namespace>/<repository>` form is also accepted). Both forms normalize
to **`docker.io/<namespace>/<repository>`**. There is no default namespace or
registry fallback. Other registries, URLs, tags, digests, nested paths, uppercase
names and malformed or empty inputs are rejected before registry login.

The namespace must exactly equal protected secret `DOCKERHUB_USERNAME`, a lowercase
Docker Hub account ID (4–30 alphanumeric characters). This release path supports
only that account's own namespace; publishing under an organization would need a
separately reviewed authorization policy. Repository names use lowercase letters,
digits and Docker repository separators (`.`, `_`, `__`, or hyphens), between
alphanumeric components. The normalized image name is limited to 255 characters.
The release owner selects the approved account/repository; examples do not select
an external namespace. Existing backend/web/collab images are not reused.

Before enabling release, the owner must create or verify the approved Docker Hub
repository and confirm **Public** visibility in Docker Hub. Supply a dedicated,
revocable Docker Hub token with only the permissions needed to push that repository
(no delete/admin access; scope to the target wherever the account supports it).
The workflow does not create repositories, change visibility or configure access.
After publishing, verify an **anonymous digest pull** before deployment; a successful
authenticated push is not proof of public visibility. The deployment host needs no
registry login for this public image. Do not copy CI publishing credentials to it.

### One-time protected configuration (maintainer action, not performed here)

1. Approve the isolated tag namespace. Restrict tag creation/update/deletion to
   trusted release maintainers using repository rules, and protect `android`
   with review/required CI. Never point a release tag at an unreviewed PR head.
2. Provision a GitHub environment named **`push-release`**, with required reviewers,
   self-approval disabled where supported, administrator bypass disabled, and
   deployment tag rules admitting `push-relay-v*` (and `v*` only if retaining the
   normal Android release path). Do not authorize branches. Confirm plan/support
   for these protections; do not silently omit unavailable protection.
3. Only after approval, set environment variable **`PUSH_RELEASE_ENABLED=true`**.
   Missing/false opt-in refuses publication before Docker Hub login or APK signing.
   GitHub can auto-create a referenced environment without protection; therefore
   its name alone is not a gate. Leave opt-in unset until protections are verified.
4. Set protected environment variable **`PUSH_RELAY_DOCKERHUB_REPO`** and secrets
   **`DOCKERHUB_USERNAME`** / **`DOCKERHUB_TOKEN`** in **`push-release`**. Missing,
   malformed or mismatched configuration/credentials fail closed before Git fetch
   or registry login, with no credential values in errors or metadata. No registry
   credential is used by PR/tests. Relay publishing has only `contents: read` and
   requests no GitHub package-write permission. APK building retains read-only
   access; only its separate publisher has `contents: write` for GitHub assets.
5. Keep the existing authorized Android signing secrets in the protected release
   configuration, and the `multica-android-cd` self-hosted runner restricted to
   trusted repository releases. Configure the public repository variables below
   before building. Do not inspect or copy unrelated secrets.

The release workflows fail closed without opt-in; no protection or publishing
permission was created or widened while developing this change. Environment/tag
protection, Docker Hub public visibility/anonymous pull verification and actual origin/
Firebase approval remain release-owner prerequisites, not claims of readiness.

## Pairing handoff to the operator

Confirm the approved host, `linux/amd64` or `linux/arm64` Docker platform, TLS
entry point and actual phone-reachable API origin before filling these values.
Examples are templates, not testable endpoints. Keep trailing slashes off origins.

| Approved value | Relay runtime / host | Android release repository variable |
| --- | --- | --- |
| HTTPS relay origin | TLS proxy -> loopback port 8088 | `MULTICA_ANDROID_PUSH_RELAY_URL` |
| Actual HTTPS API origin | `RELAY_UPSTREAM` | `MULTICA_ANDROID_PUSH_UPSTREAM_URL` (also APK default API) |
| Matching Web origin | Not used by relay | `MULTICA_ANDROID_WEB_URL` |
| Approved Firebase project ID | `RELAY_FCM_PROJECT` | `MULTICA_ANDROID_FIREBASE_PROJECT_ID` |
| Application ID | `RELAY_PACKAGE=ai.multica.mobile` | Existing production ID `ai.multica.mobile` |
| APK signer SHA-256 | Record in handoff | Existing `MULTICA_ANDROID_CERT_SHA256` |
| Android Firebase client JSON | **Not** relay sending credentials | Existing secret `MULTICA_ANDROID_GOOGLE_SERVICES_JSON` |
| FCM v1 sending identity | ADC/workload identity or read-only credential file | **Never** passed to CI/APK |
| Stable random AES key/backend UUID | Protected `RELAY_KEY` / stable `RELAY_BACKEND_ID` | UUID obtained from authenticated relay config |

The Android workflow maps the public URL variables to
`EXPO_PUBLIC_PUSH_RELAY_URL`, `EXPO_PUBLIC_PUSH_UPSTREAM_URL`,
`EXPO_PUBLIC_API_URL` and `EXPO_PUBLIC_WEB_URL`. It refuses missing/non-HTTPS/
mismatched push origins, verifies actual native APK metadata and Firebase
resources, retains the existing signer and checks the APK/sidecar hash/source.
Changing the trusted pair requires prebuild and a new signed APK, not a JS update.

Only configuration owners supply client/signing material through existing
GitHub encrypted secrets; relay credentials/key stay in the deployment secret
manager. Comments should contain readiness or non-sensitive references, never
PATs, FCM tokens, passwords, private keys or configuration JSON. The user grants
their own dedicated PAT in the client. A discovered Firebase project/client
configuration is not authorization to use it or evidence of a sender/device test.

## Release mapping and artifacts

For example, isolated tag `push-relay-v0.9.16` at source `<40-character SHA>`:

- Image tags: `docker.io/<approved-namespace>/<approved-repository>:push-relay-v0.9.16` and
  `docker.io/<approved-namespace>/<approved-repository>:sha-<full source SHA>`.
- OCI version `v0.9.16`, revision `<full SHA>`, source repository URL.
- Multi-platform index: **linux/amd64 + linux/arm64** using the same Dockerfile.
  Buildx/QEMU builds the ARM64 variant; CI's PR build is AMD64 only. Actual ARM64
  runtime acceptance is not implied. Other platforms are not supported here.
- Deploy **`docker.io/<approved-namespace>/<approved-repository>@sha256:<index digest>`** from the
  successful run, never a moving version/SHA tag. Rerunning a build can change
  a tag's digest because the base image/dependencies may change; only the digest
  is immutable. No `latest` tag is written.
- **Push Relay Release → Summary** records pin/version/source. Artifact
  **`push-relay-image`** (30 days) contains `relay-image.json` with reference,
  source, release tag, version and platforms. Retain that non-secret record in
  the deployment record. Buildx also emits provenance/SBOM.
- **Android APK Release → android-apk** (3 days) contains
  `multica-0.9.16-9017.apk`, `.apk.sha256`, `.apk.json`. On the fork, the existing
  publisher creates a non-Latest GitHub Release under the **isolated tag**, with
  these same assets. The JSON now records Firebase project and compiled origins,
  in addition to source SHA, application ID, versionCode, signer and APK hash.
  Check its source against `relay-image.json` and its origins/project against
  the operator's approved deployment. A synthetic fixture is not an APK.

The versionCode formula remains `1 + major*1000000 + minor*1000 + patch`; choose
one higher than all existing releases for the same app/signer. Normal and isolated
tag namespaces share that Android version sequence. As in the normal Android
runbook, update the mobile version/default code before the release commit.

After review, CI and protected configuration are complete, the release owner
uses the normal annotated-tag push, but **only the isolated namespace**:

```bash
git fetch origin android
# Select and verify the reviewed release commit already in origin/android.
git tag -a push-relay-vX.Y.Z <reviewed-commit> -m 'Push relay and Android vX.Y.Z'
git push origin refs/tags/push-relay-vX.Y.Z
```

Approve only the expected environment/tag/SHA. Verify both workflows, download
`relay-image.json` and the APK/sidecars, and verify the published multi-platform
index by digest. Publication of one artifact does not mean the other succeeded;
do not deploy/handoff an incomplete pair. A tag is not a deployment. No release
tag, image push, protected secret upload or deployment is performed by this PR.
For source or configuration corrections use a **new reviewed patch version**;
do not move a published tag or replace its APK assets.

### Existing APK release verification on retry

A retry is successful only if the **already published assets themselves** match
the approved release. The publisher downloads the existing APK, JSON and checksum
into a private temporary directory, validates their own hashes and inspects the
actual APK using build-tools 36.0.0 (`apksigner`, `aapt`, `aapt2`) and `unzip`.
It checks the approved certificate, application/version/code, native ABI, bundle,
cleartext policy, compiled relay/upstream origins and Firebase project resource.
The build also embeds a non-secret `assets/multica-release.json` source/config
record **inside the signature-covered APK**; the publisher compares it with the
approved source/configuration, not merely an editable sidecar. The record is
build provenance from the trusted publisher, not independent reproducible-build
attestation or device acceptance.

Missing/duplicate assets, invalid/unreadable metadata, configuration/source or
signature mismatches and inconsistent APK/sidecar/checksum fail closed and ask
for a new reviewed version. An old APK without the signed record cannot be
accepted as verified by this publisher. Existing assets are never deleted,
overwritten or uploaded on the retry path. A matching prior APK may legitimately
have a different hash from the fresh build because timestamps differ: it must
satisfy its **own** integrity and semantic constraints, not byte equality to the
new build. A failed release lookup is not proof of absence; a separate successful
API response must confirm an accessible repository with no such release before
fresh creation. Ambiguous/auth/network failures do not fall through to creation.

The hosted APK publisher now provisions Node 22, JDK 17 and Android build-tools
36.0.0 to perform these checks; it requires only the public certificate digest,
not a signing key or Firebase sending credential. PR relay CI installs the same
Android tools and runs the signed synthetic APK regressions with
`MULTICA_TEST_ANDROID_TOOLS=1`; no GitHub release or device is used by those tests.

## Digest-pinned Compose rollout and rollback

Work only in the approved relay environment; never run the root Multica Compose
stack for this operation. Copy `push-relay/compose.yaml` and `.env.example` to a
protected operator-owned deployment directory. Set `RELAY_IMAGE` from the exact
`relay-image.json` reference and fill approved runtime values. Protect `.env`
(mode 0600), its parent and credential file; environment inspection is privileged
access to the relay. To keep it outside that directory, use the same absolute
`RELAY_ENV_FILE` and Compose `--env-file` path consistently for all commands.
Mount sending credentials read-only and make them readable
by **UID/GID 10001** without world-readable permissions. With workload identity,
omit the example credential bind and use the platform's approved ADC mechanism.
Never pass credentials as image build arguments or add them to the build context.
The Docker build context is allowlisted to the Dockerfile, requirements and app.

The named `/state` volume is initialized for UID/GID 10001 by the image. If using
an existing volume/bind directory, explicitly verify ownership/mode and capacity
before starting; do not reset it to solve permission failures. Keep SQLite/WAL/
lock on local disk, one replica only. The container is non-root/read-only, drops
capabilities, uses no-new-privileges, a temporary `/tmp`, restart-unless-stopped,
and binds only `127.0.0.1:8088`. Put the approved HTTPS/rate-limiting proxy in front.
Keep health details internal or behind the approved probe/network ACL; do not
publish metrics/IDs by exposing `/healthz` unconditionally.

The approved `webserver` host is **linux/amd64** and has standalone Compose
**`/usr/local/bin/docker-compose` v2.24.7**, without a `docker compose` plugin.
Use the available Compose v2 interface consistently for rollout, stop and rollback;
the Bash array below supports either interface. This does not install a plugin or
change the host. The multi-platform image index includes the host's AMD64 variant;
ARM64 publication/runtime still needs separate verification.

On an approved first install or upgrade (commands do not authorize a deployment):

```bash
set -euo pipefail
# Inside the dedicated deployment directory, with the same project name every time:
if docker compose version >/dev/null 2>&1; then
  compose=(docker compose)
else
  compose=(/usr/local/bin/docker-compose)
fi
"${compose[@]}" version
"${compose[@]}" -p multica-push-relay config --quiet
# Set this to relay-image.json's exact reference. Do not paste publishing credentials.
approved_image='docker.io/<approved-namespace>/<approved-repository>@sha256:<index-digest>'
# A fresh config proves no cached Docker Hub login was needed to pull this digest.
( anonymous_config=$(mktemp -d)
  trap 'rm -rf "$anonymous_config"' EXIT
  DOCKER_CONFIG="$anonymous_config" docker pull "$approved_image"
)
# Continue only after the anonymous pull succeeds and RELAY_IMAGE matches that pin.
"${compose[@]}" -p multica-push-relay pull relay
"${compose[@]}" -p multica-push-relay up -d --no-build relay
# Host-side liveness only; separately verify external TLS/origin and upstream auth_ack.
python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8088/healthz', timeout=3)"
```

Before upgrade, record the old image digest, version, Compose project/volume,
configuration references and proxy changes; stop only `relay`, then take a
consistent encrypted backup of its entire state directory (including WAL), with
the stable AES key backed up separately. Confirm the destination version's
relay-owned schema is backward compatible before promising rollback. This release
adds no new runtime schema change relative to the preceding snapshot repair.
Never change backend UUID/key or delete the volume during a normal image update.

To stop, use `"${compose[@]}" -p multica-push-relay stop relay` with the same
interface and deployment directory; withdraw only this
relay's proxy route if necessary and retain state/key. For compatible rollback,
stop relay, restore `RELAY_IMAGE` to the recorded old digest, then use the same
`"${compose[@]}" -p multica-push-relay pull relay` and
`"${compose[@]}" -p multica-push-relay up -d --no-build relay` commands with the
same project/volume. Do not use `down -v`. For an incompatible
schema, use the reviewed recovery plan rather than blindly reopening an old DB.
Restoring old state can resurrect revoked bindings; revoke PATs and re-enroll as
needed. Rollback never changes/restarts the original Multica server/database.

Record actual image digest/platform, upstream deployment version, TLS/health,
same-volume restart result and APK hash/version/source/signer/pair. Then validate
real FCM acceptance and Android receipt/display/click separately with approved
synthetic accounts and devices; a container health check, matching build or JVM
transport test cannot establish those results.
