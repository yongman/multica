// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invalidateSessionEpoch } from "@/data/session-epoch";
import { PushTargetSchema } from "./schemas";

const mocks = vi.hoisted(() => ({ backend: "https://upstream.example.test", token: "test-user-session" }));
vi.mock("@/data/api", () => ({ api: { getToken: () => mocks.token },
  ApiError: class extends Error { constructor(message: string, public status: number) { super(message); } } }));
vi.mock("@/data/server-config-store", () => ({ getServerConfig: () => ({ apiUrl: mocks.backend }) }));
const id = "ac5ecdd0-4f13-4c42-9622-558405322705";

beforeEach(() => {
  vi.resetModules();
  invalidateSessionEpoch();
  mocks.backend = "https://upstream.example.test";
  vi.stubEnv("EXPO_PUBLIC_PUSH_RELAY_URL", "https://relay.example.test");
  vi.stubEnv("EXPO_PUBLIC_PUSH_UPSTREAM_URL", mocks.backend);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it("sends consent only to the compiled trusted origin without following redirects", async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true, status: 204 });
  vi.stubGlobal("fetch", fetch);
  const { pushRelay } = await import("./relay-client");
  await pushRelay.authorize("mul_test-personal-token");
  expect(fetch).toHaveBeenCalledWith("https://relay.example.test/v1/authorize", expect.objectContaining({
    credentials: "omit", redirect: "error", headers: {
      "Content-Type": "application/json", Authorization: "Bearer test-user-session",
    }, body: JSON.stringify({ credential: "mul_test-personal-token" }),
  }));
});

it.each(["http://relay.example.test", "https://user:secret@relay.example.test", "https://relay.example.test/path", "https://relay.example.test?url=evil", ""])(
  "does not transmit credentials to invalid relay configuration %s", async (url) => {
    vi.stubEnv("EXPO_PUBLIC_PUSH_RELAY_URL", url);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const { pushRelay } = await import("./relay-client");
    await expect(pushRelay.authorize("pat")).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("refuses another backend but can still revoke at the old trusted relay", async () => {
  const { pushRelay, trustedRelayUrl } = await import("./relay-client");
  mocks.backend = "https://another.example.test";
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await expect(pushRelay.getPushConfig()).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  expect(trustedRelayUrl()).toBe("https://relay.example.test");
});

it("rejects malformed relay responses and a session changed during parsing", async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ enabled: "yes" }) });
  vi.stubGlobal("fetch", fetch);
  const { pushRelay } = await import("./relay-client");
  await expect(pushRelay.getPushConfig()).rejects.toThrow();
  fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => {
    const { invalidateSessionEpoch: invalidate } = await import("@/data/session-epoch");
    invalidate();
    return { enabled: true };
  } });
  await expect(pushRelay.getPushConfig()).rejects.toThrow("Session changed");
});

it("accepts typed UUID destinations, never arbitrary payload URLs or workspace paths", () => {
  const shared = { workspace_id: id, workspace: "source" };
  expect(PushTargetSchema.safeParse({ ...shared, kind: "chat", chat_session_id: id, message_id: id }).success).toBe(true);
  expect(PushTargetSchema.safeParse({ ...shared, kind: "issue", issue_id: id, comment_id: null }).success).toBe(true);
  for (const target of [{ kind: "url", url: "https://evil.example.test" },
    { ...shared, kind: "issue", issue_id: "../other", comment_id: null },
    { ...shared, kind: "issue", issue_id: id, comment_id: null, workspace: "https://evil.example.test" }]) {
    expect(PushTargetSchema.safeParse(target).success).toBe(false);
  }
});
