import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function pushReleaseConfig(env, required = false) {
  const relay = env.EXPO_PUBLIC_PUSH_RELAY_URL;
  const upstream = env.EXPO_PUBLIC_PUSH_UPSTREAM_URL;
  if (!required && !relay && !upstream) return { pushRelayUrl: null, pushUpstreamUrl: null };
  const origin = (value) => {
    try {
      const url = new URL(value);
      if (url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash &&
          url.pathname === "/" && [url.origin, `${url.origin}/`].includes(value)) return url.origin;
    } catch { /* Report only the configuration name, never its value. */ }
    throw new Error("Push release requires a pair of HTTPS origins without credentials, paths, query or fragment");
  };
  const pair = { pushRelayUrl: origin(relay), pushUpstreamUrl: origin(upstream) };
  if (origin(env.EXPO_PUBLIC_API_URL) !== pair.pushUpstreamUrl) {
    throw new Error("Push upstream must match the APK API origin");
  }
  return pair;
}

// aapt dump xmltree emits one E: block per element, followed by its attributes.
export function verifyPushManifest(tree, pair) {
  for (const [name, expected] of [
    ["RELAY_ORIGIN", pair.pushRelayUrl], ["UPSTREAM_ORIGIN", pair.pushUpstreamUrl],
  ]) {
    const matches = tree.split(/^\s*E: /m).filter((block) =>
      block.startsWith("meta-data ") &&
      block.includes(`="ai.multica.taskpush.${name}"`));
    if (matches.length !== 1 || !matches[0].includes(`android:value`) ||
        !new RegExp(`android:value[^=]*="${expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"(?: |$)`, "m").test(matches[0])) {
      throw new Error("APK manifest does not embed the expected trusted relay/upstream pair");
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const pair = pushReleaseConfig(process.env, true);
    if (process.argv[2] === "verify-manifest") verifyPushManifest(readFileSync(0, "utf8"), pair);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
