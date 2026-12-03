import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pushReleaseConfig, verifyPushManifest } from "./push-release-config.mjs";

const script = fileURLToPath(new URL("./android-release.mjs", import.meta.url));

function preflight(overrides) {
  return spawnSync(process.execPath, [script], {
    encoding: "utf8",
    env: {
      ...process.env,
      EXPO_PUBLIC_API_URL: "https://api.example.test",
      EXPO_PUBLIC_WEB_URL: "https://app.example.test",
      EXPO_ANDROID_ALLOW_CLEARTEXT: "",
      MULTICA_ANDROID_KEYSTORE: "",
      MULTICA_ANDROID_STORE_PASSWORD_FILE: "",
      MULTICA_ANDROID_KEY_ALIAS: "",
      EXPO_PUBLIC_PUSH_RELAY_URL: "",
      EXPO_PUBLIC_PUSH_UPSTREAM_URL: "",
      ...overrides,
    },
  });
}

test("refuses to build without explicit release signing inputs", () => {
  const result = preflight({});
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /MULTICA_ANDROID_KEYSTORE is required/);
  assert.equal(result.stdout, "");
});

test("rejects HTTP before invoking the build unless explicitly enabled", () => {
  const result = preflight({ EXPO_PUBLIC_API_URL: "http://10.0.2.2:8080" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /HTTP requires EXPO_ANDROID_ALLOW_CLEARTEXT=1/);
  const enabled = preflight({
    EXPO_PUBLIC_API_URL: "http://10.0.2.2:8080",
    EXPO_ANDROID_ALLOW_CLEARTEXT: "1",
  });
  assert.match(enabled.stderr, /MULTICA_ANDROID_KEYSTORE is required/);
});

test("rejects credentials and non-origin endpoints without echoing credentials", () => {
  for (const url of ["https://user:private-password@example.test", "https://example.test/api"]) {
    const result = preflight({ EXPO_PUBLIC_API_URL: url });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /must be an HTTP\(S\) origin/);
    assert.doesNotMatch(result.stdout + result.stderr, /private-password/);
  }
});

const origins = {
  EXPO_PUBLIC_PUSH_RELAY_URL: "https://relay.example.test",
  EXPO_PUBLIC_PUSH_UPSTREAM_URL: "https://api.example.test",
  EXPO_PUBLIC_API_URL: "https://api.example.test",
};
test("push release requires an explicit matching HTTPS pair before using signing inputs", () => {
  assert.deepEqual(pushReleaseConfig({}), { pushRelayUrl: null, pushUpstreamUrl: null });
  assert.throws(() => pushReleaseConfig({}, true), /pair of HTTPS origins/);
  for (const value of ["", "http://relay.example.test", "https://relay.example.test/api",
    "https://relay.example.test/?q=1", "https://user:private-password@relay.example.test"]) {
    const result = preflight({ ...origins, EXPO_PUBLIC_PUSH_RELAY_URL: value });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /pair of HTTPS origins/);
    assert.doesNotMatch(result.stdout + result.stderr, /private-password/);
  }
  const wrong = preflight({ ...origins, EXPO_PUBLIC_PUSH_UPSTREAM_URL: "https://other.example.test" });
  assert.match(wrong.stderr, /must match the APK API origin/);
  assert.match(preflight(origins).stderr, /MULTICA_ANDROID_KEYSTORE is required/);
});

function manifest(pair) {
  return Object.entries({ RELAY_ORIGIN: pair.pushRelayUrl, UPSTREAM_ORIGIN: pair.pushUpstreamUrl })
    .map(([name, value]) => `    E: meta-data (line=20)\n      A: android:name(0x01010003)="ai.multica.taskpush.${name}" (Raw: "ai.multica.taskpush.${name}")\n      A: android:value(0x01010024)="${value}" (Raw: "${value}")`).join("\n");
}
test("APK manifest verification rejects missing, duplicate and mismatched native metadata", () => {
  const pair = pushReleaseConfig(origins, true);
  verifyPushManifest(manifest(pair), pair);
  for (const tree of ["", manifest({ ...pair, pushRelayUrl: "https://other.example.test" }),
    manifest(pair) + "\n" + manifest(pair), manifest(pair).replaceAll("android:value", "android:resource")]) {
    assert.throws(() => verifyPushManifest(tree, pair), /APK manifest/);
  }
});

test("isolated tag publishes only source-matched APK sidecars and rejects a mismatched pairing", (t) => {
  const root = mkdtempSync(join(tmpdir(), "push-apk-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = join(root, "checkout");
  const remote = join(root, "remote");
  const run = (command, args, options = {}) => {
    const result = spawnSync(command, args, { cwd: root, encoding: "utf8", ...options });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  run("git", ["init", "--bare", remote]);
  run("git", ["clone", remote, checkout]);
  const git = (...args) => run("git", args, { cwd: checkout });
  git("config", "user.name", "Release Fixture");
  git("config", "user.email", "release@example.test");
  git("checkout", "-b", "android");
  git("commit", "--allow-empty", "-m", "fixture");
  const source = git("rev-parse", "HEAD");
  git("tag", "-a", "push-relay-v1.2.3", "-m", "fixture");
  git("push", "origin", "android", "--tags");
  const scripts = join(checkout, "apps/mobile/scripts");
  mkdirSync(scripts, { recursive: true });
  copyFileSync(new URL("./push-release-config.mjs", import.meta.url), join(scripts, "push-release-config.mjs"));
  const artifact = join(root, "android-apk");
  mkdirSync(artifact);
  const apk = "multica-1.2.3-1002004.apk";
  writeFileSync(join(artifact, apk), "synthetic artifact, not an installable APK");
  const sha256 = createHash("sha256").update("synthetic artifact, not an installable APK").digest("hex");
  writeFileSync(join(artifact, `${apk}.sha256`), `${sha256}  ${apk}\n`);
  const metadata = { sourceCommit: source, sourceDirty: false, applicationId: "ai.multica.mobile",
    appEnv: "production", cleartextAllowed: false, version: "1.2.3", versionCode: 1002004,
    firebaseConfigured: true, firebaseProjectId: "fixture-project", abis: ["arm64-v8a"],
    sha256, apiUrl: origins.EXPO_PUBLIC_API_URL, ...pushReleaseConfig(origins, true) };
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), '#!/bin/sh\nif [ "$2" = view ]; then exit 1; fi\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
  const env = { ...process.env, ...origins, PUSH_RELEASE_ENABLED: "true", GITHUB_REF: "refs/tags/push-relay-v1.2.3",
    GITHUB_SHA: source, GITHUB_REPOSITORY: "yongman/multica", RUNNER_TEMP: root,
    MULTICA_ANDROID_FIREBASE_PROJECT_ID: "fixture-project", PATH: `${bin}:${process.env.PATH}` };
  const invoke = () => spawnSync("bash", [fileURLToPath(new URL("./android-tag-release.sh", import.meta.url)), "publish"],
    { cwd: checkout, env, encoding: "utf8" });
  for (const override of [{ pushRelayUrl: "https://other.example.test" }, { sourceCommit: "0".repeat(40) },
    { firebaseProjectId: "other-project" }]) {
    writeFileSync(join(artifact, `${apk}.json`), JSON.stringify({ ...metadata, ...override }));
    const result = invoke();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /metadata does not match/);
  }
  writeFileSync(join(artifact, `${apk}.json`), JSON.stringify(metadata));
  const result = invoke();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /create\npush-relay-v1.2.3\n/);
  assert.match(result.stdout, /--latest=false/);
  assert.match(result.stdout, /multica-1.2.3-1002004.apk.sha256/);
});
