// @vitest-environment node
import { useEffect, type ReactElement, type ReactNode } from "react";
import { Alert, ToastAndroid } from "react-native";
import { router } from "expo-router";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { Agent, Project, RuntimeDevice, Squad } from "@multica/core/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import NewIssueModal from "@/app/(app)/[workspace]/new-issue";
import { IssueChildren } from "./issue-children";
import { api } from "@/data/api";
import { issueKeys } from "@/data/queries/issue-keys";
import { projectKeys } from "@/data/queries/projects";
import { patchProjectsList } from "@/data/realtime/project-ws-updaters";
import { useNewIssueDraftStore } from "@/data/stores/new-issue-draft-store";
import { useSquadsRealtime } from "@/data/realtime/use-squads-realtime";
import { usePresenceRealtime } from "@/data/realtime/use-presence-realtime";
import { squadListOptions } from "@/data/queries/squads";
import { runtimeListOptions } from "@/data/queries/runtimes";

const state = vi.hoisted(() => ({
  values: [] as unknown[],
  cursor: 0,
  platform: "android",
  params: { workspace: "demo" } as Record<string, string>,
  qc: undefined as unknown as QueryClient,
  setups: [] as ((ws: unknown, wsId: string) => unknown)[],
  createIssue: vi.fn(),
  quickCreate: vi.fn(),
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useEffect: vi.fn(),
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => {
    const index = state.cursor++;
    if (!(index in state.values))
      state.values[index] = typeof initial === "function" ? initial() : initial;
    return [
      state.values[index],
      (value: unknown) => {
        state.values[index] = value;
      },
    ];
  },
}));
vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  Alert: { alert: vi.fn() },
  Keyboard: { dismiss: vi.fn() },
  ToastAndroid: {
    BOTTOM: "bottom",
    LONG: "long",
    showWithGravity: vi.fn(),
  },
  Platform: {
    get OS() {
      return state.platform;
    },
  },
  ScrollView: "ScrollView",
  TextInput: "TextInput",
  View: "View",
}));
vi.mock("expo-router", () => ({
  Stack: { Screen: "Screen" },
  router: { back: vi.fn(), push: vi.fn() },
  useLocalSearchParams: () => state.params,
  useNavigation: () => ({ isFocused: () => true }),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: 24 }),
}));
vi.mock("react-native-keyboard-controller", () => ({
  useKeyboardState: () => true,
}));
vi.mock("@/components/ui/keyboard-avoiding-view", () => ({
  KeyboardAvoidingView: "KeyboardAvoidingView",
}));
vi.mock("@/components/ui/actor-avatar", () => ({ ActorAvatar: "ActorAvatar" }));
vi.mock("@/components/ui/text", () => ({ Text: "Text" }));
vi.mock("@/components/ui/button", () => ({ Button: "Button" }));
vi.mock("@/components/ui/icon-button", () => ({ IconButton: "IconButton" }));
vi.mock("@/components/issue/issue-row", () => ({ IssueRow: "IssueRow" }));
vi.mock("@/components/issue/submit-issue-button", () => ({
  SubmitIssueButton: "SubmitIssueButton",
}));
vi.mock("@/components/issue/create-form-attribute-row", () => ({
  CreateFormAttributeRow: "CreateFormAttributeRow",
  CreateFormProjectChip: "CreateFormProjectChip",
}));
vi.mock("@/components/issue/mention-suggestion-bar", () => ({
  MentionSuggestionBar: "MentionSuggestionBar",
}));
vi.mock("@/components/issue/description-field", () => ({
  DescriptionField: "DescriptionField",
}));
vi.mock("@/lib/use-mention-input", () => ({
  useMentionInput: () => ({
    suggestionBar: { visible: true },
    serialize: () => "",
  }),
}));
vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (key: string) => key }) }));
vi.mock("@/data/auth-store", () => ({
  useAuthStore: (select: (s: unknown) => unknown) =>
    select({ user: { id: "user-1" } }),
}));
vi.mock("@/data/workspace-store", () => ({
  useWorkspaceStore: (select: (s: unknown) => unknown) =>
    select({
      currentWorkspaceId: "ws-1",
      currentWorkspaceSlug: "demo",
    }),
}));
vi.mock("@/data/stores/new-issue-draft-store", async (original) => {
  const { useNewIssueDraftStore: store } =
    await original<typeof import("@/data/stores/new-issue-draft-store")>();
  return {
    useNewIssueDraftStore: Object.assign(
      (select: (s: ReturnType<typeof store.getState>) => unknown) =>
        select(store.getState()),
      store,
    ),
  };
});
vi.mock("@/data/mutations/issues", () => ({
  useCreateIssue: () => ({
    isPending: false,
    mutateAsync: state.createIssue,
  }),
  useQuickCreateIssue: () => ({
    isPending: false,
    mutateAsync: state.quickCreate,
  }),
}));
vi.mock("@/data/api", () => ({
  api: { listSquads: vi.fn(), listRuntimes: vi.fn() },
  ApiError: class extends Error {},
}));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => state.qc,
  // Read real QueryClient data each time the screen is evaluated. Real active
  // QueryObservers below perform the network/refetch lifecycle after events.
  useQuery: ({ queryKey }: { queryKey: readonly unknown[] }) => ({
    data: state.qc.getQueryData(queryKey),
    isError: false,
  }),
}));
vi.mock("@/lib/use-ws-subscriptions", () => ({
  useWSSubscriptions: (setup: (ws: unknown, wsId: string) => unknown) =>
    state.setups.push(setup),
}));

const agent = {
  id: "leader",
  runtime_id: "runtime",
  name: "Leader",
  permission_mode: "private",
  owner_id: "user-1",
  archived_at: null,
} as Agent;
const squad = {
  id: "squad",
  name: "Team",
  leader_id: agent.id,
  archived_at: null,
} as Squad;
const runtime = { id: "runtime", status: "online" } as RuntimeDevice;
const cleanup: (() => void)[] = [];

type Node = ReactElement<Record<string, any>>;
function find(
  node: ReactNode,
  match: (node: Node) => boolean,
): Node | undefined {
  if (!node || typeof node !== "object" || !("props" in node)) return;
  const element = node as Node;
  if (match(element)) return element;
  for (const child of [element.props.children].flat(2)) {
    const found = find(child, match);
    if (found) return found;
  }
}

function render() {
  state.cursor = 0;
  const modal = NewIssueModal() as Node;
  const form = modal.type as (props: Node["props"]) => ReactNode;
  return form(modal.props);
}

function mountSubIssueForm() {
  state.cursor = 0;
  // The modal snapshots the cached defaults before mounting its form.
  expect(NewIssueModal()).toBeNull();
  vi.mocked(useEffect).mockImplementationOnce((effect) => {
    const dispose = effect();
    if (dispose) cleanup.push(dispose);
  });
  render();
}

function submit(tree: ReactNode) {
  const screen = find(tree, (node) => node.type === "Screen")!;
  return screen.props.options.headerRight().props;
}

function prompt(tree: ReactNode) {
  return find(
    tree,
    (node) => node.props.accessibilityLabel === "new.agent_prompt",
  )!.props;
}

function mode(tree: ReactNode, key: "new.manual_mode" | "new.agent_mode") {
  return find(
    tree,
    (node) =>
      node.type === "Button" &&
      node.props.role === "tab" &&
      (node.props.children as Node)?.props.children === key,
  )!.props;
}

function title(tree: ReactNode) {
  return find(
    tree,
    (node) => node.props.accessibilityLabel === "new.title_placeholder",
  )!.props;
}

function readyForm() {
  useNewIssueDraftStore.getState().setCreator({ type: "squad", id: squad.id });
  mode(render(), "new.agent_mode").onPress();
  prompt(render()).onChangeText("Preserve this request");
  expect(submit(render()).disabled).toBe(false);
}

function subscriptions(hook: () => void) {
  hook();
  const handlers = new Map<string, () => void>();
  const ws = {
    on: (event: string, callback: () => void) => {
      handlers.set(event, callback);
      return () => {};
    },
    onReconnect: (callback: () => void) => {
      handlers.set("reconnect", callback);
      return () => {};
    },
  };
  state.setups.at(-1)!(ws, "ws-1");
  return handlers;
}

beforeEach(() => {
  state.params = { workspace: "demo" };
  vi.mocked(router.push).mockClear();
  state.values = [];
  state.setups = [];
  state.platform = "android";
  state.qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  state.qc.setQueryData(["agents", "ws-1"], [agent]);
  state.qc.setQueryData(
    ["members", "ws-1"],
    [{ user_id: "user-1", role: "owner" }],
  );
  state.qc.setQueryData(["squads", "ws-1"], [squad]);
  state.qc.setQueryData(["runtimes", "ws-1"], [runtime]);
  useNewIssueDraftStore.getState().reset();
  vi.mocked(api.listSquads).mockReset();
  vi.mocked(api.listRuntimes).mockReset();
  state.createIssue.mockReset().mockResolvedValue({});
  state.quickCreate.mockReset().mockResolvedValue(undefined);
  vi.mocked(router.back).mockClear();
  vi.mocked(Alert.alert).mockClear();
  vi.mocked(ToastAndroid.showWithGravity).mockClear();
});
afterEach(() => {
  for (const unsubscribe of cleanup.splice(0)) unsubscribe();
  state.qc.clear();
});

describe("new issue regression wiring (native drawing mocked)", () => {
  it.each([0, 1])("opens sub-issue creation with %i existing children", async (count) => {
    const children = count ? [{ id: "child" }] : [];
    state.qc.setQueryData(issueKeys.children("ws-1", "parent"), children);
    state.qc.setQueryData(issueKeys.detail("ws-1", "parent"), {
      id: "parent", workspace_id: "ws-1", project_id: "project",
      assignee_type: "member", assignee_id: "user-1",
    });
    state.qc.setQueryData(projectKeys.detail("ws-1", "project"), { id: "project" });
    const section = IssueChildren({ issueId: "parent" });
    const row = find(section, (node) => node.type === "IssueRow");
    expect(row?.props.issue).toEqual(children[0]);
    if (row) {
      row.props.onPress();
      expect(router.push).toHaveBeenCalledWith("/demo/issue/child");
    }
    find(section, (node) => node.props.accessibilityLabel === "detail.create_sub_issue")!.props.onPress();
    const route = vi.mocked(router.push).mock.calls.at(-1)![0];
    expect(route).toEqual({
      pathname: "/[workspace]/new-issue",
      params: { workspace: "demo", parentIssueId: "parent" },
    });
    state.params = (route as { params: Record<string, string> }).params;
    mountSubIssueForm();
    expect(useNewIssueDraftStore.getState()).toMatchObject({
      assignee: { type: "member", id: "user-1" }, project: { id: "project" },
    });
    if (count) {
      readyForm();
      await submit(render()).onPress();
      expect(state.quickCreate).toHaveBeenCalledWith(expect.objectContaining({
        squad_id: squad.id, parent_issue_id: "parent", project_id: "project",
      }));
    } else {
      mode(render(), "new.manual_mode").onPress();
      title(render()).onChangeText("First child");
      await submit(render()).onPress();
      expect(state.createIssue).toHaveBeenCalledWith(expect.objectContaining({
        title: "First child", parent_issue_id: "parent", project_id: "project",
        assignee_type: "member", assignee_id: "user-1",
      }));
    }
    expect(router.back).toHaveBeenCalledOnce();
  });

  describe("archived projects", () => {
    const project = { id: "project", archived_at: "2026-12-01" };
    const parent = { id: "parent", workspace_id: "ws-1", project_id: project.id };
    const parentKey = issueKeys.detail("ws-1", parent.id);

    beforeEach(() => {
      state.params.parentIssueId = parent.id;
      state.qc.setQueryData(parentKey, parent);
      state.qc.setQueryData(projectKeys.detail("ws-1", project.id), project);
    });

    it.each(["before opening", "while editing"])(
      "allows a manual child when the parent's project is archived %s",
      async (when) => {
        if (when === "while editing") {
          const active = { ...project, archived_at: null };
          state.qc.setQueryData(projectKeys.detail("ws-1", project.id), active);
          state.qc.setQueryData(projectKeys.list("ws-1"), [active]);
        }
        mountSubIssueForm();
        mode(render(), "new.manual_mode").onPress();
        title(render()).onChangeText("Continue work");
        if (when === "while editing") patchProjectsList(state.qc, "ws-1", project);
        await submit(render()).onPress();
        expect(state.createIssue).toHaveBeenCalledWith(expect.objectContaining({
          title: "Continue work", parent_issue_id: parent.id, project_id: project.id,
        }));
        expect(router.back).toHaveBeenCalledOnce();
      },
    );

    it.each(["agent", "squad"] as const)("lets the %s inherit the archived project through the parent", async (type) => {
      mountSubIssueForm();
      const id = type === "agent" ? agent.id : squad.id;
      useNewIssueDraftStore.getState().setCreator({ type, id });
      prompt(render()).onChangeText("Continue work");
      await submit(render()).onPress();
      expect(state.quickCreate).toHaveBeenCalledWith({
        prompt: "Continue work", parent_issue_id: parent.id, [`${type}_id`]: id,
      });
    });

    it("blocks a top-level issue in an archived project", () => {
      state.params = { workspace: "demo", projectId: project.id };
      state.cursor = 0;
      expect(find(NewIssueModal(), (node) => node.props.children === "new.project_unavailable")).toBeDefined();
    });

    it("keeps an explicit project override only while it is active", async () => {
      mountSubIssueForm();
      const other = { id: "other", archived_at: null } as Project;
      state.qc.setQueryData(projectKeys.list("ws-1"), [project, other]);
      useNewIssueDraftStore.getState().setProject(other);
      readyForm();
      patchProjectsList(state.qc, "ws-1", { id: other.id, archived_at: project.archived_at });
      expect(submit(render()).disabled).toBe(true);
      patchProjectsList(state.qc, "ws-1", { id: other.id, archived_at: null });
      await submit(render()).onPress();
      expect(state.quickCreate).toHaveBeenCalledWith(expect.objectContaining({
        project_id: other.id, parent_issue_id: parent.id,
      }));
    });

    it("blocks the archived project when the parent moves elsewhere during editing", () => {
      mountSubIssueForm();
      readyForm();
      state.qc.setQueryData(parentKey, { ...parent, project_id: "other" });
      expect(submit(render()).disabled).toBe(true);
      mode(render(), "new.manual_mode").onPress();
      title(render()).onChangeText("Continue work");
      expect(submit(render()).disabled).toBe(true);
    });
  });

  it("checks inherited agent permissions and rechecks membership before manual submission", async () => {
    state.params.parentIssueId = "parent";
    state.qc.setQueryData(issueKeys.detail("ws-1", "parent"), {
      id: "parent", workspace_id: "ws-1", assignee_type: "agent", assignee_id: agent.id,
    });
    state.qc.setQueryData(["agents", "ws-1"], [{ ...agent, owner_id: "other" }]);
    mountSubIssueForm();
    mode(render(), "new.manual_mode").onPress();
    title(render()).onChangeText("Child without a project");
    expect(submit(render()).disabled).toBe(true);
    useNewIssueDraftStore.getState().setAssignee(null);
    expect(submit(render()).disabled).toBe(false);
    state.qc.setQueryData(["members", "ws-1"], [{ user_id: "user-1", role: "guest" }]);
    await submit(render()).onPress();
    expect(state.createIssue).not.toHaveBeenCalled();
  });

  it.each(["guest", null])("keeps child navigation available with role %s without offering creation", (role) => {
    state.qc.setQueryData(["members", "ws-1"], role ? [{ user_id: "user-1", role }] : []);
    const key = issueKeys.children("ws-1", "parent");
    state.qc.setQueryData(key, []);
    expect(IssueChildren({ issueId: "parent" })).toBeNull();
    state.qc.setQueryData(key, [{ id: "child" }]);
    const section = IssueChildren({ issueId: "parent" });
    expect(find(section, (node) => node.type === "IconButton")).toBeUndefined();
    expect(find(section, (node) => node.type === "IssueRow")).toBeDefined();
  });

  it("opens Android creation in agent mode and reopens there after choosing manual", () => {
    const tree = render();
    expect(mode(tree, "new.agent_mode")["aria-selected"]).toBe(true);
    expect(mode(tree, "new.manual_mode").accessibilityState.selected).toBe(false);
    expect(prompt(tree).value).toBe("");
    expect(submit(tree).disabled).toBe(true);

    mode(tree, "new.manual_mode").onPress();
    expect(mode(render(), "new.manual_mode")["aria-selected"]).toBe(true);
    state.values = [];
    expect(mode(render(), "new.agent_mode")["aria-selected"]).toBe(true);
  });

  it("keeps iOS creation in manual mode", () => {
    state.platform = "ios";
    expect(mode(render(), "new.manual_mode")["aria-selected"]).toBe(true);
  });

  it.each(["agent", "squad"] as const)(
    "submits the default Android agent mode through quick-create with a selected %s",
    async (type) => {
      prompt(render()).onChangeText("  Create an onboarding checklist  ");
      expect(submit(render()).disabled).toBe(true);
      useNewIssueDraftStore.getState().setCreator({
        type,
        id: type === "agent" ? agent.id : squad.id,
      });
      useNewIssueDraftStore.getState().setProject({ id: "project" } as Project);
      await submit(render()).onPress();
      expect(state.quickCreate).toHaveBeenCalledWith({
        prompt: "Create an onboarding checklist",
        [type === "agent" ? "agent_id" : "squad_id"]:
          type === "agent" ? agent.id : squad.id,
        project_id: "project",
      });
      expect(state.createIssue).not.toHaveBeenCalled();
      expect(router.back).toHaveBeenCalledOnce();
      expect(ToastAndroid.showWithGravity).toHaveBeenCalledWith(
        "new.agent_inbox",
        "long",
        "bottom",
      );
      expect(Alert.alert).not.toHaveBeenCalled();
    },
  );

  it("preserves both drafts through mode switches and submits the manual form", async () => {
    prompt(render()).onChangeText("Keep the agent request");
    const draft = useNewIssueDraftStore.getState();
    draft.setCreator({ type: "agent", id: agent.id });
    draft.setProject({ id: "project" } as Project);
    draft.setAssignee({ type: "member", id: "user-1" });
    draft.setPriority("high");
    draft.setDueDate("2026-12-01");
    mode(render(), "new.manual_mode").onPress();
    expect(submit(render()).disabled).toBe(true);
    title(render()).onChangeText("  Create manually  ");
    mode(render(), "new.agent_mode").onPress();
    expect(prompt(render()).value).toBe("Keep the agent request");
    expect(useNewIssueDraftStore.getState()).toMatchObject({
      creator: { type: "agent", id: agent.id },
      project: { id: "project" },
    });
    mode(render(), "new.manual_mode").onPress();
    expect(title(render()).value).toBe("  Create manually  ");
    await submit(render()).onPress();
    expect(state.createIssue).toHaveBeenCalledWith({
      title: "Create manually",
      description: undefined,
      status: "todo",
      priority: "high",
      assignee_type: "member",
      assignee_id: "user-1",
      due_date: "2026-12-01",
      project_id: "project",
    });
    expect(state.quickCreate).not.toHaveBeenCalled();
    expect(router.back).toHaveBeenCalledOnce();
  });

  it("allows manual creation when no agents or squads are available", async () => {
    state.qc.setQueryData(["agents", "ws-1"], []);
    state.qc.setQueryData(["squads", "ws-1"], []);
    const tree = render();
    expect(
      find(tree, (node) => node.props.children === "new.no_creators"),
    ).toBeDefined();
    expect(submit(tree).disabled).toBe(true);
    mode(tree, "new.manual_mode").onPress();
    title(render()).onChangeText("Manual fallback");
    await submit(render()).onPress();
    expect(state.createIssue).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Manual fallback" }),
    );
  });

  it.each([
    ["squad:updated", { ...squad, archived_at: "2026-11-28" }],
    ["squad:updated", { ...squad, leader_id: "unavailable-leader" }],
    ["squad:deleted", null],
    ["reconnect", null],
  ] as const)(
    "blocks a selected squad after %s and keeps the prompt",
    async (event, changed) => {
      readyForm();
      const observer = new QueryObserver(state.qc, squadListOptions("ws-1"));
      cleanup.push(observer.subscribe(() => {}));
      const next = changed ? [changed] : [];
      vi.mocked(api.listSquads).mockResolvedValue(next);
      subscriptions(useSquadsRealtime).get(event)!();
      await vi.waitFor(() =>
        expect(state.qc.getQueryData(["squads", "ws-1"])).toEqual(next),
      );
      expect(submit(render()).disabled).toBe(true);
      expect(prompt(render()).value).toBe("Preserve this request");
    },
  );

  it("blocks an owner-visible runtime after an offline event without an agent projection", async () => {
    readyForm();
    const observer = new QueryObserver(state.qc, runtimeListOptions("ws-1"));
    cleanup.push(observer.subscribe(() => {}));
    const offline = [{ ...runtime, status: "offline" as const }];
    vi.mocked(api.listRuntimes).mockResolvedValue(offline);
    subscriptions(usePresenceRealtime).get("agent:status")!();
    await vi.waitFor(() =>
      expect(state.qc.getQueryData(["runtimes", "ws-1"])).toEqual(offline),
    );
    expect(submit(render()).disabled).toBe(true);
    expect(prompt(render()).value).toBe("Preserve this request");
  });

  it.each(["android", "ios"])(
    "reserves the input and footer when %s keyboard content is only 170dp tall",
    (platform) => {
      state.platform = platform;
      mode(render(), "new.manual_mode").onPress();
      const tree = render();
      find(
        tree,
        (node) =>
          node.type === "View" && node.props.onLayout && !node.props.role,
      )!.props.onLayout({ nativeEvent: { layout: { height: 170 } } });
      find(tree, (node) => node.props.role === "tablist")!.props.onLayout({
        nativeEvent: { layout: { height: 72 } },
      });
      const updated = render();
      const suggestions = find(
        updated,
        (node) => node.type === "MentionSuggestionBar",
      )!;
      expect(suggestions.props.maxHeight).toBe(34);
      expect(suggestions.props.maxHeight + 72 + 64).toBe(170);
      expect(
        find(updated, (node) => node.type === "KeyboardAvoidingView")!.props
          .behavior,
      ).toBe(platform === "ios" ? "padding" : undefined);
      expect(
        find(updated, (node) => node.props.role === "tablist")!.props.className,
      ).toContain("shrink-0");
      expect(
        find(updated, (node) => node.type === "ScrollView")!.props.className,
      ).toContain("min-h-0");
    },
  );
});
