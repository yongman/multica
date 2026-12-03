// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConfigContext } from "expo/config";
import createConfig from "./app.config";
import { version as projectVersion } from "./package.json";
import { relayMetadata } from "./plugins/with-push-relay";

afterEach(() => vi.unstubAllEnvs());

describe("iOS scene lifecycle configuration", () => {
  it("resolves native presenters from the foregrounded scene", () => {
    const requireFromTest = createRequire(import.meta.url);
    const requireFromExpo = createRequire(requireFromTest.resolve("expo/package.json"));
    const modulesCoreRoot = dirname(
      requireFromExpo.resolve("expo-modules-core/package.json"),
    );
    const utilities = readFileSync(
      join(modulesCoreRoot, "ios", "Utilities", "Utilities.swift"),
      "utf8",
    );

    expect(utilities).toContain("return SceneGeometry.keyWindow()");
    expect(utilities).not.toContain(
      "UIApplication.shared.keyWindow?.rootViewController",
    );
  });

  it.each([
    [undefined, "Multica (Dev)", "ai.multica.mobile.dev"],
    ["development", "Multica (Dev)", "ai.multica.mobile.dev"],
    ["staging", "Multica (Staging)", "ai.multica.mobile.staging"],
    ["production", "Multica", "ai.multica.mobile"],
  ])("enables scene support for %s without changing app identity", (env, name, bundleIdentifier) => {
    vi.stubEnv("APP_ENV", env);
    vi.stubEnv("EXPO_BUNDLE_IDENTIFIER_DEV", undefined);
    vi.stubEnv("EXPO_BUNDLE_IDENTIFIER_STAGING", undefined);
    vi.stubEnv("EXPO_BUNDLE_IDENTIFIER_PROD", undefined);
    vi.stubEnv("EXPO_ANDROID_PACKAGE_DEV", undefined);
    vi.stubEnv("EXPO_ANDROID_PACKAGE_STAGING", undefined);
    vi.stubEnv("EXPO_ANDROID_PACKAGE_PROD", undefined);
    const config = createConfig({ config: {} } as ConfigContext);

    expect(config.name).toBe(name);
    expect(config.ios?.bundleIdentifier).toBe(bundleIdentifier);
    expect(config.android?.package).toBe(bundleIdentifier);
    expect(config.scheme).toBe("multica");
    expect(config.plugins).toContainEqual([
      "expo-build-properties",
      {
        android: { minSdkVersion: 24, usesCleartextTraffic: false },
        ios: { buildReactNativeFromSource: true, enableSceneSupport: true },
      },
    ]);
  });

  it.each([
    ["development", "com.example.multica.dev"],
    ["staging", "com.example.multica.staging"],
    ["production", "com.example.multica"],
  ])("preserves signing overrides for %s", (env, bundleIdentifier) => {
    vi.stubEnv("APP_ENV", env);
    vi.stubEnv("EXPO_BUNDLE_IDENTIFIER_DEV", "com.example.multica.dev");
    vi.stubEnv("EXPO_BUNDLE_IDENTIFIER_STAGING", "com.example.multica.staging");
    vi.stubEnv("EXPO_BUNDLE_IDENTIFIER_PROD", "com.example.multica");
    vi.stubEnv("EXPO_APPLE_TEAM_ID", "ABCDE12345");

    const config = createConfig({ config: {} } as ConfigContext);
    expect(config.ios).toMatchObject({ bundleIdentifier, appleTeamId: "ABCDE12345" });
    expect(config.scheme).toBe("multica");
  });
});

describe("Android build identity", () => {
  it("defaults to the project version and its release build number", () => {
    vi.stubEnv("APP_ENV", "production");
    vi.stubEnv("EXPO_ANDROID_VERSION_NAME", undefined);
    vi.stubEnv("EXPO_ANDROID_VERSION_CODE", undefined);
    const [major, minor, patch] = projectVersion.split(".").map(Number);
    const config = createConfig({ config: {} } as ConfigContext);
    expect(config.version).toBe(projectVersion);
    expect(config.android?.versionCode).toBe(1 + major * 1_000_000 + minor * 1_000 + patch);
  });

  it("keeps package overrides isolated between variants", () => {
    vi.stubEnv("EXPO_ANDROID_PACKAGE_PROD", "com.example.multica");
    vi.stubEnv("APP_ENV", "staging");
    expect(createConfig({ config: {} } as ConfigContext).android?.package).toBe("ai.multica.mobile.staging");
    vi.stubEnv("APP_ENV", "production");
    vi.stubEnv("EXPO_ANDROID_VERSION_NAME", "0.1.16");
    vi.stubEnv("EXPO_ANDROID_VERSION_CODE", "17");
    const config = createConfig({ config: {} } as ConfigContext);
    expect(config.version).toBe("0.1.16");
    expect(config.android).toMatchObject({
      package: "com.example.multica", versionCode: 17, softwareKeyboardLayoutMode: "resize",
    });
  });

  it.each(["0", "-1", "1.5", "NaN", "2100000001"])("rejects invalid versionCode %s", (code) => {
    vi.stubEnv("EXPO_ANDROID_VERSION_CODE", code);
    expect(() => createConfig({ config: {} } as ConfigContext)).toThrow("EXPO_ANDROID_VERSION_CODE");
  });

  it("requires an explicit cleartext opt-in and rejects unknown variants", () => {
    vi.stubEnv("EXPO_ANDROID_ALLOW_CLEARTEXT", "1");
    expect(createConfig({ config: {} } as ConfigContext).plugins).toContainEqual([
      "expo-build-properties",
      {
        android: { minSdkVersion: 24, usesCleartextTraffic: true },
        ios: { buildReactNativeFromSource: true, enableSceneSupport: true },
      },
    ]);
    vi.stubEnv("APP_ENV", "prodution");
    expect(() => createConfig({ config: {} } as ConfigContext)).toThrow("Unsupported APP_ENV");
  });
});

describe("native relay origin configuration", () => {
  it("compiles the same deliberate pair into Android application metadata", () => {
    vi.stubEnv("EXPO_PUBLIC_PUSH_RELAY_URL", "https://relay.example.test");
    vi.stubEnv("EXPO_PUBLIC_PUSH_UPSTREAM_URL", "https://upstream.example.test");
    expect(createConfig({ config: {} } as ConfigContext).plugins).toContainEqual([
      "./plugins/with-push-relay", { relay: "https://relay.example.test", upstream: "https://upstream.example.test" },
    ]);
    expect(relayMetadata({ relay: "https://relay.example.test/", upstream: "https://upstream.example.test" })).toEqual([
      { $: { "android:name": "ai.multica.taskpush.RELAY_ORIGIN", "android:value": "https://relay.example.test" } },
      { $: { "android:name": "ai.multica.taskpush.UPSTREAM_ORIGIN", "android:value": "https://upstream.example.test" } },
    ]);
    expect(relayMetadata({ relay: "", upstream: "" })).toEqual([]);
  });

  it.each(["http://relay.example.test", "https://relay.example.test/path", "https://user:secret@relay.example.test",
    "https://relay.example.test?q=1", "https://relay.example.test#fragment", ""])("refuses invalid native relay origin %s", (relay) => {
    expect(() => relayMetadata({ relay, upstream: "https://upstream.example.test" })).toThrow();
    expect(() => relayMetadata({ upstream: relay, relay: "https://relay.example.test" })).toThrow();
  });
});

describe("Firebase Android configuration", () => {
  it("supports an unconfigured build and rejects server credentials or a foreign package", () => {
    vi.stubEnv("MULTICA_ANDROID_GOOGLE_SERVICES_FILE", undefined);
    expect(createConfig({ config: {} } as ConfigContext).android?.googleServicesFile).toBeUndefined();
    const dir = mkdtempSync(join(tmpdir(), "multica-firebase-config-"));
    const file = join(dir, "client.json");
    vi.stubEnv("MULTICA_ANDROID_GOOGLE_SERVICES_FILE", file);
    vi.stubEnv("APP_ENV", "production");
    try {
      writeFileSync(file, JSON.stringify({ type: "service_account", private_key: "synthetic-not-a-real-key" }));
      expect(() => createConfig({ config: {} } as ConfigContext)).toThrow("never server credentials");
      const client = {
        project_info: { project_id: "synthetic-project", project_number: "123" },
        client: [{ client_info: { android_client_info: { package_name: "ai.multica.mobile.staging" } } }],
      };
      writeFileSync(file, JSON.stringify(client));
      expect(() => createConfig({ config: {} } as ConfigContext)).toThrow("matching this package");
      client.client[0].client_info.android_client_info.package_name = "ai.multica.mobile";
      writeFileSync(file, JSON.stringify(client));
      expect(createConfig({ config: {} } as ConfigContext).android?.googleServicesFile).toBe(file);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
