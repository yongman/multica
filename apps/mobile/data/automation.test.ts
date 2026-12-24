import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import {
  automationAccess,
  canReplay,
  matchesChat,
  routineActions,
  routineDetailSchema,
  routinePath,
  routineSchema,
  validQuietHours,
} from "./automation";
import { automationOptions, batchRoutines, createRoutine, runRoutine } from "./queries/automation";

const workspace = vi.hoisted(() => {
  process.env.EXPO_PUBLIC_API_URL = "https://api.example.test";
  return { currentWorkspaceId: "west" };
});
vi.mock("@/data/workspace-store", () => ({
  getCurrentSlug: () => "other-slug",
  useWorkspaceStore: { getState: () => workspace },
}));
vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  Networking: { clearCookies: (done: () => void) => done() },
}));
vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "0.1.1" } } }));
vi.mock("expo-secure-store", () => ({ getItemAsync: async () => null }));

const row = routineSchema.parse({
  id: "weekly",
  workspace_id: "west",
  title: "Weekly summary",
  execution_mode: "run_only",
  status: "active",
  created_by_type: "member",
  created_by_id: "owner",
  assignee_id: "lead",
  created_at: "2026-01-01",
  updated_at: "2026-01-02",
});

afterEach(() => {
  workspace.currentWorkspaceId = "west";
  vi.unstubAllGlobals();
});

describe("automation routes and capabilities", () => {
  it("hides guests, protects default rules and respects distinct collaborator capabilities", () => {
    expect(automationAccess(null).visible).toBe(false);
    expect(automationAccess("guest").visible).toBe(false);
    expect(automationAccess("member")).toEqual({ visible: true, admin: false });
    expect(automationAccess("owner").admin).toBe(true);
    expect(automationAccess("admin").admin).toBe(true);
    expect(routineActions({ ...row, can_write: false })).toEqual({ write: false, manage: false, run: false });
    expect(routineActions({ ...row, can_write: true, can_manage_access: false })).toEqual({
      write: true,
      manage: false,
      run: true,
    });
    expect(routineActions({ ...row, status: "paused" }).run).toBe(false);
    expect(routineActions(row).write).toBe(true);
    expect(row.assignee_type).toBe("agent");
  });

  it("keeps workspace caches distinct, rejects malformed details and forwards workspace and HTTP failures", async () => {
    const qc = new QueryClient();
    const path = routinePath("a/b");
    const options = (ws: string) => automationOptions(ws, path, routineDetailSchema);
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ autopilot: row, triggers: [] }))
      .mockResolvedValueOnce(Response.json({}, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ autopilot: {} }));
    vi.stubGlobal("fetch", request);
    await expect(qc.fetchQuery(options("west"))).resolves.toMatchObject({
      autopilot: row,
      collaborators: [],
    });
    expect(request).toHaveBeenCalledWith(
      "https://api.example.test/api/autopilots/a%2Fb",
      expect.objectContaining({
        headers: expect.objectContaining({ "X-Workspace-ID": "west" }),
        signal: expect.any(AbortSignal),
      }),
    );
    expect(request.mock.calls[0][1].headers).not.toHaveProperty("X-Workspace-Slug");
    expect(qc.getQueryData(options("east").queryKey)).toBeUndefined();
    await expect(qc.fetchQuery(options("east"))).rejects.toMatchObject({ status: 403 });
    await expect(qc.fetchQuery(options("east"))).rejects.toThrow("Invalid automation response");
    qc.clear();
  });

  it("creates a routine and preserves skipped run status and manual retry identity", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json(row))
      .mockResolvedValueOnce(
        Response.json({ id: "run", autopilot_id: row.id, status: "skipped", reason_code: "offline" }),
      );
    vi.stubGlobal("fetch", request);
    const body = { title: row.title, execution_mode: "run_only", assignee_id: "lead" };
    const created = await createRoutine("west", body);
    expect(request).toHaveBeenCalledWith(
      "https://api.example.test/api/autopilots",
      expect.objectContaining({ method: "POST", body: JSON.stringify(body) }),
    );
    await expect(runRoutine("west", created.id, "same-action")).resolves.toMatchObject({
      status: "skipped",
      reason_code: "offline",
    });
    expect(request).toHaveBeenCalledWith(
      "https://api.example.test/api/autopilots/weekly/trigger",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "Idempotency-Key": "same-action" }),
      }),
    );
  });

  it("reports only failed batch rows, skips read-only records and stops on workspace switch", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({}, { status: 409 }));
    vi.stubGlobal("fetch", request);
    const rows = [row, { ...row, id: "read", can_write: false }, { ...row, id: "conflict" }];
    expect(await batchRoutines("west", rows, "paused")).toEqual(["conflict"]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0][1]).toMatchObject({
      method: "PATCH",
      body: JSON.stringify({ status: "paused" }),
    });
    workspace.currentWorkspaceId = "east";
    await expect(batchRoutines("west", rows, "delete")).rejects.toThrow("Workspace changed");
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("stops a batch midway if the user switches workspaces", async () => {
    const request = vi.fn(async () => {
      workspace.currentWorkspaceId = "east";
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal("fetch", request);
    await expect(batchRoutines("west", [row, { ...row, id: "second" }], "delete")).rejects.toThrow(
      "Workspace changed",
    );
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("matches chat scopes, accepts overnight quiet hours and gates delivery replay", () => {
    const chat = { kind: "check" as const, status: "active", agent_id: "a" };
    const filter = { scope: "active", kind: "recurring", source: "", agent_id: "a" };
    expect(matchesChat(chat, filter)).toBe(true);
    for (const change of [{ source: "system" }, { scope: "paused" }, { agent_id: "b" }, { kind: "event" }]) {
      expect(matchesChat(chat, { ...filter, ...change })).toBe(false);
    }
    const hours = { enabled: true, start: "22:00", end: "08:00", timezone: "Asia/Shanghai" };
    expect(validQuietHours(hours)).toBe(true);
    expect(validQuietHours({ ...hours, end: "24:01" })).toBe(false);
    expect(canReplay({ status: "failed", signature_status: "valid" })).toBe(true);
    expect(canReplay({ status: "failed", signature_status: "invalid" })).toBe(false);
    expect(canReplay({ status: "queued", signature_status: "valid" })).toBe(false);
  });
});
