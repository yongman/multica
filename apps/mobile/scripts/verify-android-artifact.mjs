import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, basename } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { pushReleaseConfig, verifyPushManifest } from "./push-release-config.mjs";

function requireMatch(condition, message) {
  if (!condition) throw new Error(message);
}
function json(text) {
  try { return JSON.parse(text); }
  catch { throw new Error("invalid release JSON"); }
}
function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  requireMatch(!result.error && result.status === 0, `${basename(command)} verification failed`);
  return result.stdout;
}

export function verifyAndroidArtifact(directory, source, version, code, env = process.env) {
  const name = `multica-${version}-${code}.apk`;
  const apk = join(directory, name);
  const metadata = json(readFileSync(`${apk}.json`, "utf8"));
  const pair = pushReleaseConfig(env, true);
  const certificate = (env.MULTICA_ANDROID_CERT_SHA256 ?? "").toLowerCase().replaceAll(":", "");
  requireMatch(/^[0-9a-f]{64}$/.test(certificate), "approved signing certificate is required");
  const expected = {
    sourceCommit: source, sourceDirty: false, applicationId: "ai.multica.mobile",
    appEnv: "production", version, versionCode: Number(code), abis: ["arm64-v8a"],
    cleartextAllowed: false, firebaseConfigured: true,
    firebaseProjectId: env.MULTICA_ANDROID_FIREBASE_PROJECT_ID,
    apiUrl: pair.pushUpstreamUrl, ...pair,
  };
  requireMatch(Boolean(expected.firebaseProjectId), "approved Firebase project is required");
  if (env.EXPO_PUBLIC_WEB_URL) expected.webUrl = new URL(env.EXPO_PUBLIC_WEB_URL).origin;
  for (const [key, value] of Object.entries({ ...expected, certificateSha256: certificate, embeddedBundle: true, debuggable: false })) {
    requireMatch(isDeepStrictEqual(metadata?.[key], value), `APK metadata does not match the release (${key})`);
  }
  const hash = createHash("sha256").update(readFileSync(apk)).digest("hex");
  requireMatch(metadata.sha256 === hash && readFileSync(`${apk}.sha256`, "utf8").trimEnd() === `${hash}  ${name}`,
    "APK/sidecar/checksum SHA-256 mismatch");
  const sdk = env.ANDROID_HOME ?? env.ANDROID_SDK_ROOT;
  requireMatch(Boolean(sdk), "Android SDK is required to verify the actual APK");
  const tools = join(sdk, "build-tools", "36.0.0");
  const signature = run(join(tools, "apksigner"), ["verify", "--print-certs", apk]);
  const signers = [...signature.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([a-fA-F0-9]+)$/gm)].map((m) => m[1].toLowerCase());
  requireMatch(isDeepStrictEqual(signers, [certificate]) && !signature.includes("CN=Android Debug"), "APK signer does not match the approved certificate");
  const badging = run(join(tools, "aapt"), ["dump", "badging", apk]);
  requireMatch(badging.includes(`package: name='ai.multica.mobile' versionCode='${code}' versionName='${version}'`) &&
    !badging.includes("application-debuggable"), "APK application/version/debug policy mismatch");
  const tree = run(join(tools, "aapt"), ["dump", "xmltree", apk, "AndroidManifest.xml"]);
  verifyPushManifest(tree, pair);
  requireMatch(/android:usesCleartextTraffic[^\n]*=\(type 0x12\)0x0(?:\s|$)/.test(tree), "APK must disable cleartext traffic");
  const resources = run(join(tools, "aapt2"), ["dump", "resources", apk]).split("\n");
  const projects = resources.flatMap((line, i) => /\bstring\/project_id$/.test(line.trim())
    ? [resources[i + 1]?.trim()] : []);
  requireMatch(isDeepStrictEqual(projects, [`() "${expected.firebaseProjectId}"`]), "APK Firebase project resource mismatch");
  const entries = run("unzip", ["-Z1", apk]).trim().split("\n");
  const abis = [...new Set(entries.filter((entry) => /^lib\/[^/]+\/[^/]+\.so$/.test(entry)).map((entry) => entry.split("/")[1]))].sort();
  requireMatch(isDeepStrictEqual(abis, expected.abis) && entries.includes("assets/index.android.bundle"), "APK native ABI/bundle mismatch");
  requireMatch(entries.filter((entry) => entry === "assets/multica-release.json").length === 1, "APK release record missing or ambiguous");
  const record = json(run("unzip", ["-p", apk, "assets/multica-release.json"]));
  // The source/configuration record is inside the signature-covered APK, not just a mutable sidecar.
  for (const [key, value] of Object.entries(expected)) {
    requireMatch(isDeepStrictEqual(record[key], value), `signed APK release record mismatch (${key})`);
  }
  return metadata;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { verifyAndroidArtifact(...process.argv.slice(2)); }
  catch (error) {
    console.error(`Android artifact verification failed: ${error.code ? "unreadable release asset" : error.message}`);
    process.exitCode = 1;
  }
}
