// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PushTargetSchema } from "./schemas";

const mocks = vi.hoisted(() => ({ backend: "https://upstream.example.test", token: "test-user-session",
  native: vi.fn(), fetch: vi.fn() }));
vi.mock("@/data/api", () => ({ api: { getToken: () => mocks.token },
  ApiError: class extends Error { constructor(message: string, public status: number) { super(message); } } }));
vi.mock("@/data/server-config-store", () => ({ getServerConfig: () => ({ apiUrl: mocks.backend }) }));
vi.mock("./native", () => ({ taskPush: { relayRequest: mocks.native } }));
const id = "ac5ecdd0-4f13-4c42-9622-558405322705";
const reply = (status: number, body?: unknown) => JSON.stringify({ status, body: body === undefined ? "" : JSON.stringify(body) });

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.backend = "https://upstream.example.test";
  vi.stubEnv("EXPO_PUBLIC_PUSH_RELAY_URL", "https://relay.example.test");
  vi.stubEnv("EXPO_PUBLIC_PUSH_UPSTREAM_URL", mocks.backend);
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.native.mockResolvedValue(reply(204));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it("routes authorization, config, registration and resolution through the native boundary", async () => {
  const { pushRelay } = await import("./relay-client");
  await pushRelay.authorize("mul_test-personal-token");
  mocks.native.mockResolvedValueOnce(reply(200, { enabled: true }));
  await pushRelay.getPushConfig();
  const binding = { installation_id: id, binding_id: id, backend_id: id, secret: "ab".repeat(32),
    generation: 2, token: "test-fcm-token-abcdefghijklmnop", package_name: "ai.multica.mobile", project_id: "test-project" };
  await pushRelay.registerPush(binding);
  mocks.native.mockResolvedValueOnce(reply(200, { kind: "chat", workspace_id: id, workspace: "source", chat_session_id: id, message_id: id }));
  await pushRelay.getPushTarget(id, binding);
  const calls = mocks.native.mock.calls.map(([raw]) => JSON.parse(raw));
  expect(calls.map(({ path, method }) => [path, method])).toEqual([
    ["/v1/authorize", "POST"], ["/v1/config", "GET"], ["/v1/registration", "PUT"], ["/v1/resolve", "POST"],
  ]);
  for (const input of calls) expect(input).toMatchObject({ origin: "https://relay.example.test", upstream: mocks.backend, token: mocks.token });
  expect(JSON.parse(calls[0].body)).toEqual({ credential: "mul_test-personal-token" });
  expect(mocks.fetch).not.toHaveBeenCalled();
});

it.each(["http://relay.example.test", "https://user:secret@relay.example.test", "https://relay.example.test/path", "https://relay.example.test?url=evil", ""])(
  "does not dispatch invalid relay configuration %s", async (url) => {
    vi.stubEnv("EXPO_PUBLIC_PUSH_RELAY_URL", url);
    const { pushRelay } = await import("./relay-client");
    await expect(pushRelay.authorize("pat")).rejects.toThrow();
    expect(mocks.native).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  },
);

it("refuses another backend but revokes at the original relay without a bearer", async () => {
  const { pushRelay } = await import("./relay-client");
  mocks.backend = "https://another.example.test";
  await expect(pushRelay.getPushConfig()).rejects.toThrow();
  expect(mocks.native).not.toHaveBeenCalled();
  await pushRelay.revokePush("https://relay.example.test", { secret: "synthetic-capability" });
  expect(JSON.parse(mocks.native.mock.calls[0][0])).toEqual({ origin: "https://relay.example.test", path: "/v1/revoke",
    method: "POST", body: JSON.stringify({ secret: "synthetic-capability" }) });
  await expect(pushRelay.revokePush("https://other.example.test", {})).rejects.toThrow();
  expect(mocks.native).toHaveBeenCalledTimes(1);
  expect(mocks.fetch).not.toHaveBeenCalled();
});

it("refuses malformed responses, native failures and non-success statuses without a fetch fallback", async () => {
  const { pushRelay } = await import("./relay-client");
  mocks.native.mockResolvedValueOnce(reply(200, { enabled: "yes" }));
  await expect(pushRelay.getPushConfig()).rejects.toThrow();
  mocks.native.mockRejectedValueOnce(new Error("Relay request rejected"));
  await expect(pushRelay.authorize("pat")).rejects.toThrow();
  mocks.native.mockResolvedValueOnce(reply(307));
  await expect(pushRelay.authorize("pat")).rejects.toMatchObject({ status: 307 });
  expect(mocks.fetch).not.toHaveBeenCalled();
});

it("discards a native response received after the login session changes", async () => {
  const { pushRelay } = await import("./relay-client");
  mocks.native.mockImplementationOnce(async () => {
    const { invalidateSessionEpoch } = await import("@/data/session-epoch");
    invalidateSessionEpoch();
    return reply(200, { enabled: true });
  });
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
