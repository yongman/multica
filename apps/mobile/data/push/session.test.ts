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
    status: vi.fn(), prepare: vi.fn(), retire: vi.fn(), peekTap: vi.fn(),
    revocations: vi.fn(() => "[]"), ackRevoke: vi.fn(), ackTap: vi.fn(),
  },
  api: { getPushConfig: vi.fn(), registerPush: vi.fn(), getPushTarget: vi.fn(), recheckPushTarget: vi.fn(), revokePush: vi.fn() },
}));
vi.mock("./native", () => ({ taskPush: mocks.native }));
vi.mock("@/data/api", () => ({ api: mocks.api, ApiError: class extends Error { constructor(message: string, public status: number) { super(message); } } }));
vi.mock("./relay-client", () => ({ pushRelay: mocks.api,
  pushRelayUrl: () => "https://relay.example.test", trustedRelayUrl: () => "https://relay.example.test" }));

import { ApiError } from "@/data/api";
import { acknowledgePushTap, clearPushSession, flushPushRevocations, resolvePushTap, synchronizePush, usePushStatus } from "./session";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { resolve, promise };
}

const target = { workspace_id: id, workspace: "test", issue_id: id, comment_id: null };
function selectTap(overrides = {}) {
  const raw = JSON.stringify({
    v: "1", delivery_id: id, binding_id: id, backend_id: id,
    generation: "7", expires_at: String(Math.floor(Date.now() / 1000) + 600), ...overrides,
  });
  mocks.native.peekTap.mockReturnValue(raw);
  return raw;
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
  mocks.native.peekTap.mockReturnValue("");
  mocks.native.ackTap.mockImplementation((raw: string) => {
    if (mocks.native.peekTap() === raw) mocks.native.peekTap.mockReturnValue("");
  });
  mocks.native.prepare.mockResolvedValue(JSON.stringify(input));
  mocks.api.registerPush.mockResolvedValue(undefined);
  mocks.api.recheckPushTarget.mockResolvedValue(true);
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
    expect(mocks.native.prepare).toHaveBeenCalledExactlyOnceWith("user-a", id, "https://relay.example.test", "synthetic-revoke-ticket");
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
    expect(mocks.native.prepare).toHaveBeenLastCalledWith("user-b", id, "https://relay.example.test", "synthetic-revoke-ticket");
    expect(mocks.api.registerPush).toHaveBeenCalledTimes(1);
  });

  it("does not mark read on receipt or target resolution", async () => {
    await synchronizePush("user");
    mocks.native.peekTap.mockReturnValue(JSON.stringify({
      v: "1", delivery_id: id, binding_id: id, backend_id: id,
      generation: "7", expires_at: String(Math.floor(Date.now() / 1000) + 600),
    }));
    const target = { workspace_id: id, workspace: "test", issue_id: id, comment_id: null };
    mocks.api.getPushTarget.mockResolvedValueOnce(target);
    expect(await resolvePushTap()).toEqual({ deliveryID: id, target });
    mocks.native.peekTap.mockReturnValue("{}");
    expect(await resolvePushTap()).toBeNull();
    expect(mocks.api.getPushTarget).toHaveBeenCalledTimes(1);
  });

  it("requires a fresh read of the original resource and drops denied targets", async () => {
    await synchronizePush("user");
    selectTap();
    mocks.api.getPushTarget.mockResolvedValueOnce(target);
    mocks.api.recheckPushTarget.mockResolvedValueOnce(false);
    expect(await resolvePushTap()).toBeNull();
    expect(mocks.api.recheckPushTarget).toHaveBeenCalledWith(target);
    expect(mocks.native.ackTap).toHaveBeenCalled();
  });

  it.each(["issue", "chat"] as const)("discards a %s tap if the fresh resource read loses permission", async (kind) => {
    await synchronizePush("user");
    const raw = selectTap();
    const resolved = kind === "issue" ? { ...target, kind }
      : { workspace_id: id, workspace: "source", kind, chat_session_id: id, message_id: id };
    mocks.api.getPushTarget.mockResolvedValueOnce(resolved);
    mocks.api.recheckPushTarget.mockRejectedValueOnce(new ApiError("Access revoked", 403));
    expect(await resolvePushTap()).toBeNull();
    expect(mocks.native.ackTap).toHaveBeenCalledWith(raw);
    expect(mocks.api.recheckPushTarget).toHaveBeenCalledWith(resolved);
  });

  it("drops navigation if authentication changes during target fetch", async () => {
    await synchronizePush("user");
    mocks.native.peekTap.mockReturnValue(JSON.stringify({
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

  it("preserves an in-flight tap when the same binding is refreshed", async () => {
    await synchronizePush("user");
    const raw = selectTap();
    const pending = deferred<typeof target>();
    mocks.api.getPushTarget.mockReturnValueOnce(pending.promise);
    const opening = resolvePushTap();
    await synchronizePush("user");
    pending.resolve(target);
    expect(await opening).toEqual({ deliveryID: id, target });
    expect(mocks.native.ackTap).not.toHaveBeenCalled();
    acknowledgePushTap(id);
    expect(mocks.native.ackTap).toHaveBeenCalledWith(raw);
    expect(await resolvePushTap()).toBeNull();
  });

  it.each([new Error("offline"), new ApiError("timeout", 0), new ApiError("timeout", 408),
    new ApiError("throttle", 429), new ApiError("unavailable", 503)])(
    "retains a tap after a transient lookup failure: %s", async (error) => {
      await synchronizePush("user");
      const raw = selectTap();
      mocks.api.getPushTarget.mockRejectedValueOnce(error);
      expect(await resolvePushTap()).toBeNull();
      expect(mocks.native.ackTap).not.toHaveBeenCalled();
      expect(mocks.native.peekTap()).toBe(raw);
      await synchronizePush("user");
      mocks.api.getPushTarget.mockResolvedValueOnce(target);
      expect(await resolvePushTap()).toEqual({ deliveryID: id, target });
      acknowledgePushTap(id);
      expect(mocks.native.peekTap()).toBe("");
    },
  );

  it.each([null, 400, 401, 403, 404, 410])("discards an inaccessible target: %s", async (code) => {
    await synchronizePush("user");
    const raw = selectTap();
    if (code) mocks.api.getPushTarget.mockRejectedValueOnce(new ApiError("inaccessible", code));
    else mocks.api.getPushTarget.mockResolvedValueOnce(null);
    expect(await resolvePushTap()).toBeNull();
    expect(mocks.native.ackTap).toHaveBeenCalledWith(raw);
    expect(await resolvePushTap()).toBeNull();
    expect(mocks.api.getPushTarget).toHaveBeenCalledTimes(1);
  });

  it.each(["expiry", "binding", "backend", "session", "retirement"])(
    "does not revive a pending tap after %s", async (change) => {
      await synchronizePush("user");
      const raw = selectTap();
      mocks.api.getPushTarget.mockRejectedValueOnce(new Error("offline"));
      expect(await resolvePushTap()).toBeNull();
      if (change === "expiry") {
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 601_000);
      } else if (change === "session") {
        invalidateSessionEpoch();
        clearPushSession();
      } else if (change === "retirement") {
        mocks.native.status.mockReturnValueOnce({ ...mocks.native.status(), permission: false });
        await synchronizePush("user");
      } else {
        const otherID = "4f4aad99-5e94-47ef-9e02-281abf016fa4";
        mocks.native.prepare.mockResolvedValueOnce(JSON.stringify({
          ...input, [change === "binding" ? "binding_id" : "backend_id"]: otherID,
        }));
        await synchronizePush("user");
      }
      expect(await resolvePushTap()).toBeNull();
      acknowledgePushTap(id);
      expect(mocks.api.getPushTarget).toHaveBeenCalledTimes(1);
      if (change !== "session" && change !== "retirement") {
        expect(mocks.native.ackTap).toHaveBeenCalledWith(raw);
      }
      vi.restoreAllMocks();
    },
  );

  it("does not issue concurrent lookups or let an old acknowledgement remove a newer tap", async () => {
    await synchronizePush("user");
    const raw = selectTap();
    const pending = deferred<typeof target>();
    mocks.api.getPushTarget.mockReturnValueOnce(pending.promise);
    const opening = resolvePushTap();
    expect(await resolvePushTap()).toBeNull();
    expect(mocks.api.getPushTarget).toHaveBeenCalledTimes(1);
    pending.resolve(target);
    expect(await opening).toEqual({ deliveryID: id, target });
    const newer = selectTap({ delivery_id: "4f4aad99-5e94-47ef-9e02-281abf016fa4" });
    acknowledgePushTap(id);
    expect(mocks.native.ackTap).toHaveBeenCalledWith(raw);
    expect(mocks.native.peekTap()).toBe(newer);
  });

  it("drops an in-flight result after actual binding rotation", async () => {
    await synchronizePush("user");
    selectTap();
    const pending = deferred<typeof target>();
    mocks.api.getPushTarget.mockReturnValueOnce(pending.promise);
    const opening = resolvePushTap();
    mocks.native.prepare.mockResolvedValueOnce(JSON.stringify({ ...input, generation: 8 }));
    await synchronizePush("user");
    pending.resolve(target);
    expect(await opening).toBeNull();
  });

  it.each([307, 503])("retains an offline revocation when native transport returns %s", async (code) => {
    mocks.native.revocations.mockReturnValueOnce(JSON.stringify([{
      installation_id: id, secret: input.secret, generation: 8, api_url: "https://relay.example.test",
      revocation_ticket: "synthetic-revoke-ticket",
    }]));
    mocks.api.revokePush.mockResolvedValueOnce(code);
    await flushPushRevocations();
    expect(mocks.native.ackRevoke).not.toHaveBeenCalled();
  });

  it("retries offline revocations against their original backend without a login token", async () => {
    mocks.native.revocations.mockReturnValueOnce(JSON.stringify([{
      installation_id: id, secret: input.secret, generation: 8, api_url: "https://relay.example.test",
      revocation_ticket: "synthetic-revoke-ticket",
    }]));
    mocks.api.revokePush.mockResolvedValueOnce(204);
    await flushPushRevocations();
    expect(mocks.api.revokePush).toHaveBeenCalledWith("https://relay.example.test", {
      installation_id: id, secret: input.secret, generation: 8, revocation_ticket: "synthetic-revoke-ticket",
    });
    expect(mocks.native.ackRevoke).toHaveBeenCalledWith("https://relay.example.test", 8);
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
