import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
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
