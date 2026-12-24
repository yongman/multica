import { Action, SaveForm } from "@/components/automation/controls";
import { Followups } from "@/components/automation/followups";
import { CreateFollowup } from "@/components/automation/wakeup-editor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MutationObserver, onlineManager, QueryClient } from "@tanstack/react-query";
import {
  automationAccess,
  canReplay,
  followupEvent,
  followupRun,
  matchesChat,
  routineChanges,
  routineActions,
  routineDetailSchema,
  routinePath,
  routineSchema,
  validQuietHours,
} from "./automation";
import { automationOptions, batchRoutines, createRoutine, runRoutine } from "./queries/automation";

// Simulate a hook re-render while a real Query mutation waits for connectivity.
const client = new QueryClient();
let observer: InstanceType<typeof MutationObserver> | undefined;
let pending: Promise<unknown>;
vi.mock("@/components/ui/button", () => ({ Button: "Button" }));
vi.mock("@/components/ui/text", () => ({ Text: "Text" }));
vi.mock("@/components/ui/keyboard-avoiding-view", () => ({}));
vi.mock("@/data/auth-store", () => ({ useAuthStore: () => "owner" }));
vi.mock("expo-router", () => ({ useLocalSearchParams: () => ({ workspace: "west" }) }));
vi.mock("react-native-safe-area-context", () => ({}));
vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (key: string) => key }) }));
const confirmDialog = vi.hoisted(() => vi.fn());
const hooks = vi.hoisted(() => ({ values: [] as unknown[], cursor: 0 }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => {
    const index = hooks.cursor++;
    if (!(index in hooks.values)) hooks.values[index] = initial;
    const setValue = (value: unknown) => {
      hooks.values[index] = value;
    };
    return [hooks.values[index], setValue];
  },
}));
vi.mock("@tanstack/react-query", async (original) => {
  const actual = await original<typeof import("@tanstack/react-query")>();
  return {
    ...actual,
    useQuery: () => ({}),
    useQueryClient: () => client,
    useMutation: (options: ConstructorParameters<typeof MutationObserver>[1]) => {
      observer ??= new MutationObserver(client, options);
      observer.setOptions(options);
      const current = observer;
      return {
        isPending: current.getCurrentResult().isPending,
        mutate: (variables: unknown) => {
          pending = current.mutate(variables);
        },
      };
    },
  };
});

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
  Alert: { alert: confirmDialog },
  ActivityIndicator: "ActivityIndicator",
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

describe("confirmed automation operations", () => {
  beforeEach(() => {
    client.mount();
    onlineManager.setOnline(false);
  });

  afterEach(() => {
    onlineManager.setOnline(true);
    client.unmount();
    client.clear();
    observer = undefined;
  });

  it("offers one cancel action and only resets follow-up filters and reports success after creation", () => {
    hooks.values = [];
    confirmDialog.mockClear();
    const render = () => {
      hooks.cursor = 0;
      const [toolbar, card, , filters] = Followups({ ws: "west" }).props.children;
      const [create, filter] = toolbar.props.children;
      const scope = filters && filters.props.children[0].props;
      const editor = card && CreateFollowup(card.props.children.props);
      return { create, filter, scope, editor };
    };
    render().filter.props.onPress();
    render().scope.onSelect("paused");
    render().create.props.onPress();
    const editing = render();
    expect(editing.create).toBeFalsy();
    const form = SaveForm(editing.editor.props);
    const [, cancel] = form.props.children[1].props.children;
    cancel.props.onPress();
    expect(observer?.getCurrentResult().isIdle).toBe(true);
    expect(render().editor).toBeFalsy();
    expect(render().scope.selected).toBe("paused");
    expect(confirmDialog).not.toHaveBeenCalled();

    render().create.props.onPress();
    render().editor.props.onSuccess();
    expect(render().editor).toBeFalsy();
    expect(render().scope.selected).toBe("active");
    expect(confirmDialog).toHaveBeenCalledExactlyOnceWith("saved");
  });

  it.each(["west", "east"])("resumes only the confirmed operation when online in %s", async (ws) => {
    const request = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", request);
    const render = (selected: (typeof row)[]) =>
      Action({
        ws: workspace.currentWorkspaceId,
        label: "Delete",
        confirm: selected.map((item) => item.title).join(", "),
        action: () => batchRoutines("west", selected, "delete"),
      });
    render([row]).props.onPress();
    const [, message, buttons] = confirmDialog.mock.lastCall!;
    expect(message).toBe(row.title);
    buttons[1].onPress();
    await vi.waitFor(() => expect(observer?.getCurrentResult().isPaused).toBe(true));
    workspace.currentWorkspaceId = ws;
    render([row, { ...row, id: "extra", title: "Not confirmed" }]);
    expect(request).not.toHaveBeenCalled();
    onlineManager.setOnline(true);
    if (ws === "west") {
      await expect(pending).resolves.toEqual([]);
      expect(request).toHaveBeenCalledExactlyOnceWith(
        "https://api.example.test/api/autopilots/weekly",
        expect.objectContaining({
          method: "DELETE",
          headers: expect.objectContaining({ "X-Workspace-ID": ws }),
        }),
      );
    } else {
      await expect(pending).rejects.toThrow("Workspace changed");
      expect(request).not.toHaveBeenCalled();
    }
  });

  it("locks a paused form through reconnect and unlocks the same draft for retry after failure", async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error("Unavailable")).mockResolvedValueOnce(undefined);
    const render = () => {
      const form = SaveForm({ ws: "west", children: "Draft", action: save, close: vi.fn() });
      const [submit, cancel] = form.props.children[1].props.children;
      return { locked: form.props.value, submit: submit.props, cancel: cancel.props };
    };
    render().submit.onPress();
    await vi.waitFor(() => expect(observer?.getCurrentResult().isPaused).toBe(true));
    expect(render()).toMatchObject({ locked: true, submit: { disabled: true }, cancel: { disabled: true } });
    expect(save).not.toHaveBeenCalled();
    onlineManager.setOnline(true);
    await expect(pending).rejects.toThrow("Unavailable");
    const retry = render();
    expect(retry.locked).toBe(false);
    expect(retry.submit.disabled).toBe(false);
    retry.submit.onPress();
    await pending;
    expect(save).toHaveBeenCalledTimes(2);
    expect(render().locked).toBe(false);
  });
});

it("sends only edited fields, preserving untouched Markdown and explicit clearing", () => {
  const opened = { ...row, description: "    code block  ", title: "  Weekly " };
  const draft = { ...opened, project_id: null, subscribers: [], quiet_hours: null };
  expect(routineChanges(opened, { ...draft, title: "Updated" })).toEqual({ title: "Updated" });
  expect(routineChanges(opened, { ...draft, description: "New" })).toEqual({ description: "New" });
  expect(routineChanges(opened, { ...draft, description: "" })).toEqual({ description: null });
});

it("distinguishes consumed, unstarted follow-ups from running, revoked and disabled rules", () => {
  const rule = {
    enabled: false,
    disabled_at: null,
    source: "member",
    can_manage: true,
    last_task_status: "deferred",
    task: null,
  };
  expect(followupRun(rule)).toEqual({ status: "deferred", active: true, withdraw: true });
  const task = { status: "queued", started_at: null };
  expect(followupRun({ ...rule, task }).withdraw).toBe(true);
  for (const change of [
    { task: { ...task, status: "running" } },
    { task: { ...task, started_at: "2026-12-01" } },
    { source: "system" },
    { can_manage: false },
    { disabled_at: "2026-12-01" },
    { enabled: true },
    { last_task_status: "completed" },
  ]) {
    expect(followupRun({ ...rule, ...change }).withdraw).toBe(false);
  }
});

it("applies only filters for the selected follow-up event", () => {
  const actor = { type: "member" as const, id: "user" };
  expect(followupEvent("reply", [], actor, "agent")).toEqual({
    event_types: ["comment.created"],
    filter_actor_type: "member",
    filter_actor_id: "user",
  });
  expect(followupEvent("runEnd", [], actor, "agent")).toEqual({
    event_types: ["task.completed", "task.failed", "task.cancelled"],
    filter_agent_id: "agent",
  });
  expect(followupEvent("event", ["issue.updated"], actor, "agent")).toEqual({
    event_types: ["issue.updated"],
  });
});
