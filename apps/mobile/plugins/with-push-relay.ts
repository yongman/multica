import { AndroidConfig, withAndroidManifest, type ConfigPlugin } from "expo/config-plugins";

interface RelayOrigins { relay: string; upstream: string }
export function relayMetadata({ relay, upstream }: RelayOrigins) {
  if (!relay && !upstream) return [];
  const origin = (value: string) => {
    let url: URL;
    try { url = new URL(value); }
    catch { throw new Error("Push relay configuration requires a pair of HTTPS origins"); }
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" ||
        url.search || url.hash || ![url.origin, `${url.origin}/`].includes(value)) {
      throw new Error("Push relay configuration requires a pair of HTTPS origins");
    }
    return url.origin;
  };
  return [
    { $: { "android:name": "ai.multica.taskpush.RELAY_ORIGIN", "android:value": origin(relay) } },
    { $: { "android:name": "ai.multica.taskpush.UPSTREAM_ORIGIN", "android:value": origin(upstream) } },
  ];
}

const withPushRelay: ConfigPlugin<RelayOrigins> = (config, origins) => {
  const metadata = relayMetadata(origins);
  return withAndroidManifest(config, (mod) => {
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(mod.modResults);
    app["meta-data"] = (app["meta-data"] ?? [])
      .filter((entry) => !["ai.multica.taskpush.RELAY_ORIGIN", "ai.multica.taskpush.UPSTREAM_ORIGIN"].includes(entry.$["android:name"]))
      .concat(metadata);
    return mod;
  });
};
export default withPushRelay;
