// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateSessionEpoch } from "@/data/session-epoch";
import { RegistrationSchema, validTap } from "./schemas";

const id = "ac5ecdd0-4f13-4c42-9622-558405322705";
const input = {
  installation_id: id, secret: "ab".repeat(32), generation: 7, binding_id: id,
  token: "fake-token-abcdefghijklmn", project_id: "test-project", backend_id: id, package_name: "ai.multica.mobile",
};
const mocks = vi.hoisted(() => ({
  native: {
    status: vi.fn(), prepare: vi.fn(), retire: vi.fn(), takeTap: vi.fn(),
    revocations: vi.fn(() => "[]"), ackRevoke: vi.fn(),
  },
  api: { getPushConfig: vi.fn(), registerPush: vi.fn(), getPushTarget: vi.fn() },
}));
vi.mock("./native", () => ({ taskPush: mocks.native }));
vi.mock("@/data/api", () => ({ api: mocks.api }));
vi.mock("@/data/server-config-store", () => ({ getServerConfig: () => ({ apiUrl: "https://current.example.test/backend" }) }));

import { clearPushSession, flushPushRevocations, resolvePushTap, synchronizePush, usePushStatus } from "./session";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { resolve, promise };
}

beforeEach(() => {
  vi.clearAllMocks();
  invalidateSessionEpoch();
  clearPushSession();
  mocks.native.status.mockReturnValue({
    configured: true, google_services: true, permission: true, channel: true, enabled: true,
    project_id: input.project_id, package_name: input.package_name,
  });
  mocks.api.getPushConfig.mockResolvedValue({
    enabled: true, revocation_ticket: "synthetic-revoke-ticket",
    config: { project_id: input.project_id, backend_id: id, package_name: input.package_name },
  });
  mocks.native.prepare.mockResolvedValue(JSON.stringify(input));
  mocks.api.registerPush.mockResolvedValue(undefined);
});

describe("task push session", () => {
  it("binds only after server/client configuration matches", async () => {
    mocks.api.getPushConfig.mockResolvedValueOnce({ enabled: false });
    await synchronizePush("user-a");
    expect(mocks.native.prepare).not.toHaveBeenCalled();
    expect(usePushStatus.getState().status).toBe("server_disabled");
    mocks.native.status.mockReturnValueOnce({ ...mocks.native.status(), project_id: "other-project" });
    await synchronizePush("user-a");
    expect(mocks.native.prepare).not.toHaveBeenCalled();
    expect(usePushStatus.getState().status).toBe("mismatch");
    await synchronizePush("user-a");
    expect(mocks.native.prepare).toHaveBeenCalledExactlyOnceWith("user-a", id, "https://current.example.test/backend", "synthetic-revoke-ticket");
    expect(mocks.api.registerPush).toHaveBeenCalledWith(input);
  });

  it("does not register a delayed native callback after logout", async () => {
    const pending = deferred<string>();
    mocks.native.prepare.mockReturnValueOnce(pending.promise);
    const running = synchronizePush("user-a");
    await vi.waitFor(() => expect(mocks.native.prepare).toHaveBeenCalled());
    invalidateSessionEpoch();
    clearPushSession();
    pending.resolve(JSON.stringify(input));
    await running;
    expect(mocks.api.registerPush).not.toHaveBeenCalled();
  });

  it("reconciles a newer account after an older registration finishes", async () => {
    const pending = deferred<string>();
    mocks.native.prepare.mockReturnValueOnce(pending.promise);
    const running = synchronizePush("user-a");
    await vi.waitFor(() => expect(mocks.native.prepare).toHaveBeenCalled());
    invalidateSessionEpoch();
    clearPushSession();
    const newer = synchronizePush("user-b");
    pending.resolve(JSON.stringify(input));
    await Promise.all([running, newer]);
    expect(mocks.native.prepare).toHaveBeenLastCalledWith("user-b", id, "https://current.example.test/backend", "synthetic-revoke-ticket");
    expect(mocks.api.registerPush).toHaveBeenCalledTimes(1);
  });

  it("does not mark read on receipt or target resolution", async () => {
    await synchronizePush("user");
    mocks.native.takeTap.mockReturnValue(JSON.stringify({
      v: "1", delivery_id: id, binding_id: id, backend_id: id,
      generation: "7", expires_at: String(Math.floor(Date.now() / 1000) + 600),
    }));
    const target = { workspace_id: id, workspace: "test", issue_id: id, comment_id: null };
    mocks.api.getPushTarget.mockResolvedValueOnce(target);
    expect(await resolvePushTap()).toEqual({ deliveryID: id, target });
    mocks.native.takeTap.mockReturnValue("{}");
    expect(await resolvePushTap()).toBeNull();
    expect(mocks.api.getPushTarget).toHaveBeenCalledTimes(1);
  });

  it("drops navigation if authentication changes during target fetch", async () => {
    await synchronizePush("user");
    mocks.native.takeTap.mockReturnValue(JSON.stringify({
      v: "1", delivery_id: id, binding_id: id, backend_id: id,
      generation: "7", expires_at: String(Math.floor(Date.now() / 1000) + 600),
    }));
    const pending = deferred<unknown>();
    mocks.api.getPushTarget.mockReturnValueOnce(pending.promise);
    const opened = resolvePushTap();
    invalidateSessionEpoch();
    pending.resolve({ workspace_id: id, workspace: "test", issue_id: id, comment_id: null });
    expect(await opened).toBeNull();
  });

  it("retries offline revocations against their original backend without a login token", async () => {
    mocks.native.revocations.mockReturnValueOnce(JSON.stringify([{
      installation_id: id, secret: input.secret, generation: 8, api_url: "https://old.example.test/prefix",
      revocation_ticket: "synthetic-revoke-ticket",
    }]));
    const fetch = vi.fn().mockResolvedValue({ ok: true, status: 204 });
    vi.stubGlobal("fetch", fetch);
    await flushPushRevocations();
    expect(fetch).toHaveBeenCalledWith("https://old.example.test/prefix/api/mobile-push/revoke",
      expect.objectContaining({ credentials: "omit", headers: { "Content-Type": "application/json" } }));
    expect(mocks.native.ackRevoke).toHaveBeenCalledWith("https://old.example.test/prefix", 8);
    vi.unstubAllGlobals();
  });
});

describe("push payload parsing", () => {
  it("rejects foreign bindings/backends, expiry, malformed and future versions", () => {
    const registration = RegistrationSchema.parse(input);
    const tap = { v: "1", delivery_id: id, binding_id: id, backend_id: id, generation: "7", expires_at: "1200" };
    expect(validTap(JSON.stringify(tap), registration, 1000_000)).toBeTruthy();
    for (const [key, value] of [["v", "2"], ["backend_id", "invalid"], ["generation", "8"],
      ["binding_id", "4f4aad99-5e94-47ef-9e02-281abf016fa4"], ["expires_at", "999"], ["expires_at", "4601"]]) {
      expect(validTap(JSON.stringify({ ...tap, [key]: value }), registration, 1000_000)).toBeNull();
    }
    expect(validTap("{", registration)).toBeNull();
  });
});
