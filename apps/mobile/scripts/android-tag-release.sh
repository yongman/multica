#!/usr/bin/env bash
set -euo pipefail

fail() {
  printf 'Android release: %s\n' "$*" >&2
  exit 1
}

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
tag=${GITHUB_REF#refs/tags/}
version_tag=${tag#push-relay-}
if [[ "$GITHUB_REF" != refs/tags/* ||
      ! "$version_tag" =~ ^v(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})$ ]]; then
  fail "expected vX.Y.Z or push-relay-vX.Y.Z (major 0–2099, minor and patch 0–999)"
fi
major=${BASH_REMATCH[1]}
minor=${BASH_REMATCH[2]}
patch=${BASH_REMATCH[3]}
(( major <= 2099 )) || fail "major version exceeds 2099"
version=${version_tag#v}
version_code=$((1 + major * 1000000 + minor * 1000 + patch))
apk="multica-${version}-${version_code}.apk"
source_commit=$(git rev-parse --verify "${GITHUB_SHA}^{commit}")
[[ "$(git rev-parse HEAD)" == "$source_commit" ]] || fail "checkout differs from the event SHA"

android_ref=refs/remotes/origin/android
tag_ref=refs/android-apk-release/tag

validate_release_ref() {
  local fetch_options=()
  if [[ "$(git rev-parse --is-shallow-repository)" == true ]]; then
    fetch_options+=(--unshallow)
  fi
  git fetch --no-tags --filter=blob:none "${fetch_options[@]}" origin \
    "+refs/heads/android:$android_ref" "+refs/tags/$tag:$tag_ref" ||
    fail "could not fetch android and $tag (the tag may have been deleted)"
  [[ "$(git rev-parse --verify "$tag_ref^{commit}")" == "$source_commit" ]] ||
    fail "$tag no longer points to the event commit"
  git merge-base --is-ancestor "$source_commit" "$android_ref" ||
    fail "$tag is not in android history"
}

check_payload() {
  node "$script_dir/verify-android-artifact.mjs" "$1" "$source_commit" "$version" "$version_code"
}

build_apk() (
  local signing_dir output cert
  [[ "${PUSH_RELEASE_ENABLED:-}" == true ]] || fail "configure the approved push-release environment"
  : "${EXPO_PUBLIC_WEB_URL:?Configure the matching Android Web URL}"
  node apps/mobile/scripts/push-release-config.mjs
  : "${MULTICA_ANDROID_KEYSTORE_BASE64:?Configure the release keystore secret}"
  : "${MULTICA_ANDROID_STORE_PASSWORD:?Configure the release store password secret}"
  : "${MULTICA_ANDROID_KEY_ALIAS:?Configure the release key alias secret}"
  : "${MULTICA_ANDROID_FIREBASE_PROJECT_ID:?Configure the Android release Firebase project ID}"
  : "${MULTICA_ANDROID_GOOGLE_SERVICES_JSON:?Configure the Android Firebase client config secret}"
  cert=${MULTICA_ANDROID_CERT_SHA256,,}
  cert=${cert//:/}
  [[ "$cert" =~ ^[0-9a-f]{64}$ ]] || fail "configure MULTICA_ANDROID_CERT_SHA256 with the release certificate fingerprint"

  signing_dir=$(mktemp -d "${RUNNER_TEMP:?}/android-signing.XXXXXXXX")
  trap 'rm -rf -- "$signing_dir"' EXIT
  (
    umask 077
    printf '%s' "$MULTICA_ANDROID_KEYSTORE_BASE64" | base64 --decode >"$signing_dir/keystore"
    printf '%s\n' "$MULTICA_ANDROID_STORE_PASSWORD" >"$signing_dir/store-password"
    printf '%s\n' "$MULTICA_ANDROID_GOOGLE_SERVICES_JSON" >"$signing_dir/google-services.json"
    if [[ -n "${MULTICA_ANDROID_KEY_PASSWORD:-}" ]]; then
      printf '%s\n' "$MULTICA_ANDROID_KEY_PASSWORD" >"$signing_dir/key-password"
    fi
  )
  unset MULTICA_ANDROID_KEYSTORE_BASE64 MULTICA_ANDROID_STORE_PASSWORD MULTICA_ANDROID_KEY_PASSWORD
  unset MULTICA_ANDROID_GOOGLE_SERVICES_JSON
  export MULTICA_ANDROID_GOOGLE_SERVICES_FILE="$signing_dir/google-services.json"
  jq -es --arg project "$MULTICA_ANDROID_FIREBASE_PROJECT_ID" '
    length == 1 and (.[0] |
      type == "object" and .type != "service_account" and (has("private_key") | not) and
      .project_info.project_id == $project and
      any(.client[]?; .client_info.android_client_info.package_name == "ai.multica.mobile"))
  ' "$MULTICA_ANDROID_GOOGLE_SERVICES_FILE" >/dev/null 2>&1 ||
    fail "Firebase config must be Android client JSON matching the release project and package"
  export MULTICA_ANDROID_KEYSTORE="$signing_dir/keystore"
  export MULTICA_ANDROID_STORE_PASSWORD_FILE="$signing_dir/store-password"
  if [[ -f "$signing_dir/key-password" ]]; then
    export MULTICA_ANDROID_KEY_PASSWORD_FILE="$signing_dir/key-password"
  fi

  export APP_ENV=production EXPO_ANDROID_PACKAGE_PROD=ai.multica.mobile EXPO_ANDROID_ALLOW_CLEARTEXT=0
  export EXPO_ANDROID_VERSION_NAME="$version" EXPO_ANDROID_VERSION_CODE="$version_code"
  export MULTICA_ANDROID_ABIS=arm64-v8a ANDROID_BUILD_TOOLS_VERSION=36.0.0
  export PATH="${JAVA_HOME:?}/bin:$PATH"
  pnpm -C apps/mobile android:release
  output=apps/mobile/dist/android/production
  check_payload "$output"
  mkdir "$RUNNER_TEMP/android-apk"
  cp -- "$output/$apk" "$output/$apk.json" "$output/$apk.sha256" "$RUNNER_TEMP/android-apk/"
)

publish_apk() (
  local output="${RUNNER_TEMP:?}/android-apk" existing remote state name
  [[ "${PUSH_RELEASE_ENABLED:-}" == true ]] || fail "configure the approved push-release environment"
  node apps/mobile/scripts/push-release-config.mjs
  validate_release_ref
  if existing=$(gh release view "$tag" --repo "$GITHUB_REPOSITORY" --json isDraft,assets 2>/dev/null); then
    jq -e --arg apk "$apk" '
      type == "object" and .isDraft == false and (.assets | type == "array")
    ' <<<"$existing" >/dev/null || fail "existing Release is unreadable; preserve assets and use a new reviewed version"
    for name in "$apk" "$apk.json" "$apk.sha256"; do
      jq -e --arg name "$name" '[.assets[] | select(.name == $name)] | length == 1' \
        <<<"$existing" >/dev/null || fail "existing Release assets are incomplete; preserve assets and use a new reviewed version"
    done
    remote=$(umask 077; mktemp -d "$RUNNER_TEMP/android-existing.XXXXXXXX")
    trap 'rm -rf -- "$remote"' EXIT
    gh release download "$tag" --repo "$GITHUB_REPOSITORY" --dir "$remote" \
      --pattern "$apk" --pattern "$apk.json" --pattern "$apk.sha256" ||
      fail "existing Release assets cannot be read; preserve assets and use a new reviewed version"
    check_payload "$remote" ||
      fail "existing Release verification failed; preserve assets and use a new reviewed version"
    printf 'Android release: %s existing assets verified; leaving existing assets unchanged\n' "$tag"
    return
  fi
  # A failed view is not proof of absence (it may be an auth/network failure).
  state=$(gh api graphql -f owner="${GITHUB_REPOSITORY%/*}" -f name="${GITHUB_REPOSITORY#*/}" -f tag="$tag" \
    -f query='query($owner:String!,$name:String!,$tag:String!){repository(owner:$owner,name:$name){release(tagName:$tag){id}}}') ||
    fail "release state is unreadable; preserve assets and use a new reviewed version"
  jq -e 'has("errors") == false and (.data.repository | type == "object" and has("release") and .release == null)' \
    <<<"$state" >/dev/null || fail "release absence is unconfirmed; preserve assets and use a new reviewed version"
  check_payload "$output"
  gh release create "$tag" --repo "$GITHUB_REPOSITORY" --verify-tag --latest=false \
    --title "Multica Android $version" \
    --notes 'Signed ARM64 Android APK with Firebase Android client configuration and a compiled trusted relay/upstream pair. See the JSON sidecar for origins, Firebase project, signer and source SHA. Push uses the independently deployed relay, not new backend APIs. This release does not deploy or upgrade the Multica backend.' \
    "$output/$apk" "$output/$apk.json" "$output/$apk.sha256"
)

case "${1:-}" in
  validate) validate_release_ref ;;
  build) build_apk ;;
  publish) publish_apk ;;
  *) fail "usage: android-tag-release.sh {validate|build|publish}" ;;
esac
