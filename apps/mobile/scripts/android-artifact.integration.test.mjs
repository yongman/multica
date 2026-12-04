import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// Real Android tooling/signatures, but placeholder app content and fake gh only.
test("signed synthetic APK publication and idempotent reruns", { skip: process.env.MULTICA_TEST_ANDROID_TOOLS !== "1" }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "android-publication-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
  assert.ok(sdk, "set ANDROID_HOME and install platform 36/build-tools 36.0.0");
  const tools = join(sdk, "build-tools/36.0.0");
  const run = (command, args, cwd = root) => {
    const result = spawnSync(command, args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const checkout = join(root, "checkout");
  run("git", ["init", "--bare", join(root, "git-remote")]);
  run("git", ["clone", join(root, "git-remote"), checkout]);
  const git = (...args) => run("git", args, checkout);
  git("config", "user.name", "Release Fixture");
  git("config", "user.email", "release@example.test");
  git("checkout", "-b", "android");
  git("commit", "--allow-empty", "-m", "fixture");
  const source = git("rev-parse", "HEAD");
  const tag = "push-relay-v1.2.3";
  git("tag", "-a", tag, "-m", "fixture");
  git("push", "origin", "android", "--tags");
  mkdirSync(join(checkout, "apps/mobile/scripts"), { recursive: true });
  cpSync(new URL("./push-release-config.mjs", import.meta.url), join(checkout, "apps/mobile/scripts/push-release-config.mjs"));
  const keys = ["approved", "other"].map((name) => {
    const file = join(root, `${name}.p12`);
    run("keytool", ["-genkeypair", "-storetype", "PKCS12", "-keystore", file, "-storepass", "fixture-password",
      "-alias", "fixture", "-dname", `CN=Synthetic ${name}`, "-keyalg", "RSA", "-keysize", "2048", "-validity", "1"]);
    const pem = run("keytool", ["-exportcert", "-rfc", "-keystore", file, "-storepass", "fixture-password", "-alias", "fixture"]);
    return { file, fingerprint: new X509Certificate(pem).fingerprint256.replaceAll(":", "").toLowerCase() };
  });
  const approved = {
    sourceCommit: source, sourceDirty: false, applicationId: "ai.multica.mobile", appEnv: "production",
    version: "1.2.3", versionCode: 1002004, abis: ["arm64-v8a"], cleartextAllowed: false,
    firebaseConfigured: true, firebaseProjectId: "synthetic-project", apiUrl: "https://api.example.test",
    webUrl: "https://web.example.test", pushRelayUrl: "https://relay.example.test", pushUpstreamUrl: "https://api.example.test",
  };
  const name = "multica-1.2.3-1002004.apk";
  const names = [name, `${name}.json`, `${name}.sha256`];
  let sequence = 0;
  function artifact(options = {}) {
    const dir = join(root, `artifact-${sequence++}`);
    mkdirSync(join(dir, "res/values"), { recursive: true });
    writeFileSync(join(dir, "res/values/strings.xml"), `<resources><string name="project_id">${options.project ?? approved.firebaseProjectId}</string></resources>`);
    writeFileSync(join(dir, "AndroidManifest.xml"), `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="${options.application ?? approved.applicationId}" android:versionCode="${options.code ?? approved.versionCode}" android:versionName="${options.version ?? approved.version}">
      <uses-sdk android:minSdkVersion="24" android:targetSdkVersion="36"/>
      <application android:label="Synthetic" android:debuggable="false" android:usesCleartextTraffic="false">
        <meta-data android:name="ai.multica.taskpush.RELAY_ORIGIN" android:value="${options.relay ?? approved.pushRelayUrl}"/>
        <meta-data android:name="ai.multica.taskpush.UPSTREAM_ORIGIN" android:value="${options.upstream ?? approved.pushUpstreamUrl}"/>
      </application></manifest>`);
    run(join(tools, "aapt"), ["package", "-f", "-M", "AndroidManifest.xml", "-S", "res", "-I",
      join(sdk, "platforms/android-36/android.jar"), "-F", "unsigned.apk"], dir);
    mkdirSync(join(dir, "assets"));
    mkdirSync(join(dir, `lib/${options.abi ?? "arm64-v8a"}`), { recursive: true });
    writeFileSync(join(dir, "assets/index.android.bundle"), options.marker ?? "synthetic bundle; not an application");
    writeFileSync(join(dir, "assets/multica-release.json"), JSON.stringify({ ...approved, ...options.record }));
    writeFileSync(join(dir, `lib/${options.abi ?? "arm64-v8a"}/libfixture.so`), "synthetic placeholder, not native code");
    run(join(tools, "aapt"), ["add", "unsigned.apk", "assets/index.android.bundle", "assets/multica-release.json",
      `lib/${options.abi ?? "arm64-v8a"}/libfixture.so`], dir);
    const key = keys[options.key ?? 0];
    run(join(tools, "apksigner"), ["sign", "--ks", key.file, "--ks-key-alias", "fixture", "--ks-pass", "pass:fixture-password",
      "--out", join(dir, name), join(dir, "unsigned.apk")]);
    const hash = createHash("sha256").update(readFileSync(join(dir, name))).digest("hex");
    const metadata = { ...approved, embeddedBundle: true, debuggable: false,
      certificateSha256: keys[0].fingerprint, sha256: hash, ...options.metadata };
    writeFileSync(join(dir, `${name}.json`), JSON.stringify(metadata));
    writeFileSync(join(dir, `${name}.sha256`), `${hash}  ${name}\n`);
    return dir;
  }
  const current = artifact({ marker: "new rebuild" });
  const previous = artifact({ marker: "previous build, identical approved invariants" });
  assert.notEqual(JSON.parse(readFileSync(join(current, `${name}.json`))).sha256,
    JSON.parse(readFileSync(join(previous, `${name}.json`))).sha256);
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2), state = JSON.parse(fs.readFileSync(process.env.FIXTURE_STATE));
fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify(args) + "\\n");
if (args[0] === "release" && args[1] === "view") {
  if (state.viewFail) process.exit(1);
  process.stdout.write(state.viewRaw ?? JSON.stringify(state.release));
} else if (args[0] === "release" && args[1] === "download") {
  if (state.downloadFail) process.exit(1);
  const dest = args[args.indexOf("--dir") + 1];
  for (let i = 0; i < args.length; i++) if (args[i] === "--pattern") fs.copyFileSync(path.join(state.assets, args[++i]), path.join(dest, args[i]));
} else if (args[0] === "api") {
  if (state.apiFail) process.exit(1);
  process.stdout.write(JSON.stringify(state.api ?? {data: {repository: {release: null}}}));
} else if (!(args[0] === "release" && args[1] === "create")) process.exit(90);
`, { mode: 0o700 });
  function publish(assets, overrides = {}) {
    const runtime = join(root, `run-${sequence++}`);
    mkdirSync(join(runtime, "android-apk"), { recursive: true });
    for (const file of names) cpSync(join(current, file), join(runtime, "android-apk", file));
    const state = { assets, release: { isDraft: false, assets: names.map((name) => ({ name })) }, ...overrides };
    const stateFile = join(runtime, "state.json"), log = join(runtime, "gh.jsonl");
    writeFileSync(stateFile, JSON.stringify(state));
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: runtime,
      GITHUB_REF: `refs/tags/${tag}`, GITHUB_SHA: source, GITHUB_REPOSITORY: "yongman/multica", PUSH_RELEASE_ENABLED: "true",
      EXPO_PUBLIC_API_URL: approved.apiUrl, EXPO_PUBLIC_WEB_URL: approved.webUrl,
      EXPO_PUBLIC_PUSH_RELAY_URL: approved.pushRelayUrl, EXPO_PUBLIC_PUSH_UPSTREAM_URL: approved.pushUpstreamUrl,
      MULTICA_ANDROID_FIREBASE_PROJECT_ID: approved.firebaseProjectId, MULTICA_ANDROID_CERT_SHA256: keys[0].fingerprint,
      FIXTURE_STATE: stateFile, FIXTURE_LOG: log };
    const result = spawnSync("bash", [fileURLToPath(new URL("./android-tag-release.sh", import.meta.url)), "publish"],
      { cwd: checkout, env, encoding: "utf8" });
    const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(readdirSync(runtime).some((file) => file.startsWith("android-existing.")), false, "download directory cleaned");
    return { ...result, calls };
  }
  function snapshot(dir) {
    return names.flatMap((file) => { try { return [[file, createHash("sha256").update(readFileSync(join(dir, file))).digest("hex")]]; } catch { return []; } });
  }
  function unchanged(dir, options = {}, expectedError) {
    const before = snapshot(dir);
    const result = publish(dir, options);
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /preserve assets and use a new reviewed version/);
    if (expectedError) assert.match(result.stderr, expectedError);
    assert.deepEqual(snapshot(dir), before, "published bytes never changed");
    assert.ok(result.calls.every(([a, b]) => a === "api" || (a === "release" && ["view", "download"].includes(b))), "no remote write attempted");
  }
  await t.test("fresh publication verifies actual APK and confirms absence before create", () => {
    const result = publish(previous, { viewFail: true });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls.map((call) => call.slice(0, 2)), [["release", "view"], ["api", "graphql"], ["release", "create"]]);
  });
  await t.test("matching existing release accepts different rebuild bytes without writing assets", () => {
    const before = snapshot(previous), result = publish(previous);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /existing assets verified/);
    assert.deepEqual(snapshot(previous), before);
    assert.deepEqual(result.calls.map((call) => call.slice(0, 2)), [["release", "view"], ["release", "download"]]);
  });
  for (const [label, options, expectedError] of [
    ["source sidecar", { metadata: { sourceCommit: "0".repeat(40) } }, /sourceCommit/],
    ["origin sidecar", { metadata: { pushRelayUrl: "https://old.example.test" } }, /pushRelayUrl/],
    ["project sidecar", { metadata: { firebaseProjectId: "old-project" } }, /firebaseProjectId/],
    ["signature sidecar", { metadata: { certificateSha256: keys[1].fingerprint } }, /certificateSha256/],
    ["actual source despite approved sidecar", { record: { sourceCommit: "0".repeat(40) } }, /release record mismatch/],
    ["actual API despite approved sidecar", { record: { apiUrl: "https://old.example.test" } }, /release record mismatch/],
    ["actual relay despite approved sidecar", { relay: "https://old.example.test" }, /APK manifest/],
    ["actual upstream despite approved sidecar", { upstream: "https://old.example.test" }, /APK manifest/],
    ["actual Firebase despite approved sidecar", { project: "old-project" }, /Firebase project resource/],
    ["actual app ID despite approved sidecar", { application: "ai.multica.other" }, /application\/version/],
    ["actual version despite approved sidecar", { version: "1.2.2" }, /application\/version/],
    ["actual version code despite approved sidecar", { code: 1002003 }, /application\/version/],
    ["actual ABI despite approved sidecar", { abi: "x86_64" }, /native ABI/],
    ["actual signature despite approved sidecar", { key: 1 }, /APK signer/],
  ]) await t.test(`rejects ${label}`, () => unchanged(artifact(options), {}, expectedError));
  for (const [label, mutate] of [
    ["corrupt APK", (dir) => writeFileSync(join(dir, name), "corrupt APK")],
    ["self-consistent hashes on an unsigned APK", (dir) => {
      cpSync(join(previous, "unsigned.apk"), join(dir, name));
      const hash = createHash("sha256").update(readFileSync(join(dir, name))).digest("hex");
      const file = join(dir, `${name}.json`), metadata = JSON.parse(readFileSync(file));
      metadata.sha256 = hash;
      writeFileSync(file, JSON.stringify(metadata));
      writeFileSync(join(dir, `${name}.sha256`), `${hash}  ${name}\n`);
    }],
    ["wrong checksum", (dir) => writeFileSync(join(dir, `${name}.sha256`), "0".repeat(64) + `  ${name}\n`)],
    ["wrong sidecar hash", (dir) => { const file = join(dir, `${name}.json`); const metadata = JSON.parse(readFileSync(file)); metadata.sha256 = "0".repeat(64); writeFileSync(file, JSON.stringify(metadata)); }],
    ["invalid JSON", (dir) => writeFileSync(join(dir, `${name}.json`), "invalid JSON")],
    ["missing APK", (dir) => rmSync(join(dir, name))],
    ["missing sidecar", (dir) => rmSync(join(dir, `${name}.json`))],
    ["missing checksum", (dir) => rmSync(join(dir, `${name}.sha256`))],
  ]) await t.test(`rejects ${label} without remote writes`, () => {
    const dir = join(root, `broken-${sequence++}`);
    mkdirSync(dir);
    for (const file of names) cpSync(join(previous, file), join(dir, file));
    mutate(dir);
    unchanged(dir);
  });
  for (const [label, state] of [
    ["download unreadable", { downloadFail: true }], ["invalid release JSON", { viewRaw: "invalid" }],
    ["draft", { release: { isDraft: true, assets: names.map((name) => ({ name })) } }],
    ["missing listed asset", { release: { isDraft: false, assets: [{ name }] } }],
    ["duplicate listed asset", { release: { isDraft: false, assets: [...names, name].map((name) => ({ name })) } }],
    ["API failure after view failure", { viewFail: true, apiFail: true }],
    ["API inaccessible repository", { viewFail: true, api: { data: { repository: null } } }],
    ["API incomplete metadata", { viewFail: true, api: { data: { repository: {} } } }],
    ["API existing release after view failure", { viewFail: true, api: { data: { repository: { release: { id: "fixture" } } } } }],
  ]) await t.test(`fails closed on ${label}`, () => unchanged(previous, state));
});
