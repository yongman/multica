// @vitest-environment node
import type { Agent, Issue, MemberWithUser, Squad } from "@multica/core/types";
import { beforeEach, expect, it, vi } from "vitest";
import { router } from "expo-router";
import { MentionPickerBody } from "./mention-picker-body";
import { useMentionDraftStore } from "@/data/stores/mention-draft-store";

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useMemo: (fn: () => unknown) => fn(),
  useEffect: () => {},
  useState: () => ["", vi.fn()],
}));
vi.mock("react-native", () => ({
  FlatList: "FlatList", Pressable: "Pressable", View: "View",
}));
vi.mock("expo-router", () => ({ router: { back: vi.fn() } }));
vi.mock("nativewind", () => ({ useColorScheme: () => ({ colorScheme: "light" }) }));
vi.mock("@expo/vector-icons", () => ({ Ionicons: "Ionicons" }));
vi.mock("@/components/ui/text", () => ({ Text: "Text" }));
vi.mock("@/components/ui/actor-avatar", () => ({ ActorAvatar: "ActorAvatar" }));
vi.mock("@/components/ui/status-icon", () => ({ StatusIcon: "StatusIcon" }));
vi.mock("@/lib/use-issue-statuses", () => ({
  useIssueStatuses: () => ({ iconOf: () => "", colorOf: () => "" }),
}));
vi.mock("@/lib/use-is-guest", () => ({ useIsGuest: () => false }));
vi.mock("@/lib/use-scroll-to-top-on-change", () => ({ useScrollToTopOnChange: () => null }));
vi.mock("@/lib/theme", () => ({ THEME: { light: { primary: "#000" } } }));
vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (key: string) => key }) }));
vi.mock("@/data/api", () => ({ api: {} }));
vi.mock("@/data/workspace-store", () => ({
  useWorkspaceStore: (select: (s: unknown) => unknown) =>
    select({ currentWorkspaceId: "workspace-1" }),
}));
vi.mock("@tanstack/react-query", () => ({
  queryOptions: (options: unknown) => options,
  useQuery: () => ({ data: [] }),
  useQueryClient: vi.fn(),
}));
vi.mock("@/data/stores/mention-draft-store", async (original) => {
  const { useMentionDraftStore: store, mentionsFor } = await original<typeof import("@/data/stores/mention-draft-store")>();
  return {
    mentionsFor,
    useMentionDraftStore: Object.assign(
      (select: (s: ReturnType<typeof store.getState>) => unknown) => select(store.getState()),
      store,
    ),
  };
});

const agent = { id: "agent-1", name: "Builder", runtime_id: "runtime-1" } as Agent;
const member = { user_id: "member-1", name: "Ray" } as MemberWithUser;
const squad = { id: "squad-1", name: "Engineering", leader_id: agent.id } as Squad;
const issue = { id: "issue-1", identifier: "MUL-123", title: "Example", status: "todo" } as Issue;

beforeEach(() => {
  vi.clearAllMocks();
  useMentionDraftStore.getState().clear();
});

it.each([
  [{ kind: "all" as const }, { type: "all", id: "all", name: "all" }],
  [{ kind: "member" as const, member }, { type: "member", id: member.user_id, name: member.name }],
  [{ kind: "agent" as const, agent }, { type: "agent", id: agent.id, name: agent.name }],
  [{ kind: "squad" as const, squad }, { type: "squad", id: squad.id, name: squad.name }],
  [{ kind: "issue" as const, issue }, { type: "issue", id: issue.id, name: issue.identifier }],
])("commits a %j selection before returning to the composer", (item, expected) => {
  vi.mocked(router.back).mockImplementation(() => {
    expect(useMentionDraftStore.getState().mentions).toEqual([expected]);
  });
  const list = MentionPickerBody({ query: "" });
  list.props.renderItem({ item }).props.onPress();
  expect(router.back).toHaveBeenCalledOnce();
});

it("preserves earlier mentions across reopening and keeps existing toggle behavior", () => {
  const pick = (picked: Agent) => MentionPickerBody({ query: "" }).props
    .renderItem({ item: { kind: "agent", agent: picked } }).props.onPress();
  vi.mocked(router.back).mockImplementation(() => {});
  pick(agent);
  const second = { ...agent, id: "agent-2", name: "Reviewer" };
  pick(second);
  expect(useMentionDraftStore.getState().mentions.map((m) => m.id)).toEqual([agent.id, second.id]);
  pick(agent);
  expect(useMentionDraftStore.getState().mentions.map((m) => m.id)).toEqual([second.id]);
  expect(router.back).toHaveBeenCalledTimes(3);
});

it("keeps agents without a bound runtime disabled", () => {
  const list = MentionPickerBody({ query: "" });
  const row = list.props.renderItem({ item: { kind: "agent", agent: { ...agent, runtime_id: "" } } });
  expect(row.props.disabled).toBe(true);
  expect(router.back).not.toHaveBeenCalled();
});

it("keeps project issue mentions out of other conversations and the comment composer", () => {
  vi.mocked(router.back).mockImplementation(() => {});
  const ordinary = { type: "member" as const, id: member.user_id, name: member.name };
  useMentionDraftStore.getState().toggle(ordinary);
  const list = MentionPickerBody({ query: "", mode: "chat", mentionScope: "project-one" });
  list.props.renderItem({ item: { kind: "issue", issue } }).props.onPress();
  const state = useMentionDraftStore.getState();
  expect(state.scoped["project-one"]).toEqual([{ type: "issue", id: issue.id, name: issue.identifier }]);
  expect(state.scoped["project-two"]).toBeUndefined();
  expect(state.mentions).toEqual([ordinary]);
  state.clear("project-one");
  expect(useMentionDraftStore.getState().scoped).toEqual({});
  expect(useMentionDraftStore.getState().mentions).toEqual([ordinary]);
});
