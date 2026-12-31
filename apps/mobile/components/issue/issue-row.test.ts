// @vitest-environment node
import type { Issue } from "@multica/core/types";
import { beforeEach, expect, it, vi } from "vitest";
import { IssueRow } from "./issue-row";

const state = vi.hoisted(() => ({
  workspace: { currentWorkspaceId: "ws", currentWorkspaceSlug: "team" },
  guest: false,
  focused: true,
  navigate: vi.fn(),
  update: vi.fn(),
  menu: vi.fn(),
  cleanup: () => {},
}));
vi.mock("react", () => ({
  useRef: (current: unknown) => ({ current }),
  useLayoutEffect: (setup: () => () => void) => { state.cleanup = setup(); },
}));
vi.mock("react-native", () => ({ Platform: { OS: "android" }, Pressable: "Pressable", View: "View" }));
vi.mock("expo-router", () => ({
  useNavigation: () => ({ isFocused: () => state.focused }),
  router: { navigate: state.navigate },
}));
vi.mock("@/components/ui/text", () => ({ Text: "Text" }));
vi.mock("@/components/ui/actor-avatar", () => ({ ActorAvatar: "ActorAvatar" }));
vi.mock("@/components/ui/priority-icon", () => ({ PriorityIcon: "PriorityIcon" }));
vi.mock("@/components/ui/status-icon", () => ({ StatusIcon: "StatusIcon" }));
vi.mock("./custom-status-chip", () => ({ CustomStatusChip: "CustomStatusChip" }));
vi.mock("@/lib/use-issue-statuses", () => ({ useIssueStatuses: () => ({ labelOf: String }) }));
vi.mock("@/lib/use-action-sheet", () => ({ useActionSheet: () => ({ showActionSheetWithOptions: state.menu }) }));
vi.mock("@/lib/use-is-guest", () => ({ useIsGuest: () => state.guest }));
vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: String }) }));
vi.mock("@/data/workspace-store", () => ({
  useWorkspaceStore: Object.assign((select: (value: unknown) => unknown) => select(state.workspace),
    { getState: () => state.workspace }),
}));
vi.mock("@/data/mutations/issues", () => ({ useUpdateIssue: () => ({ mutateAsync: state.update }) }));

function row(status: string, allowCompletion = true) {
  const issue = { id: "current", workspace_id: "ws", status } as Issue;
  return IssueRow({ issue, allowCompletion, onPress: vi.fn() }).props;
}

beforeEach(() => {
  vi.clearAllMocks();
  state.workspace.currentWorkspaceId = "ws";
  state.guest = false;
  state.focused = true;
});

it.each([["todo", true], ["done", true], ["todo", false]] as const)(
  "opens chat for the selected row without completing it (%s, completion=%s)", async (status, allow) => {
    row(status, allow).onLongPress();
    const [{ options, cancelButtonIndex }, choose] = state.menu.mock.calls[0];
    await choose(cancelButtonIndex);
    expect(state.navigate).not.toHaveBeenCalled();
    await choose(options.indexOf("menu.chat"));
    expect(state.navigate).toHaveBeenCalledWith({
      pathname: "/[workspace]/chat-sessions",
      params: { workspace: "team", issueId: "current" },
    });
    expect(state.update).not.toHaveBeenCalled();
    expect(options.includes("common:actions.done")).toBe(status === "todo" && allow);
  },
);

it("keeps Done separate from chat and hides chat for guests", async () => {
  row("todo").onLongPress();
  await state.menu.mock.calls[0][1](0);
  expect(state.update).toHaveBeenCalledWith({ status: "done" });
  expect(state.navigate).not.toHaveBeenCalled();
  state.guest = true;
  expect(row("done").onLongPress).toBeUndefined();
});

it.each(["blur", "workspace", "recycle"])("ignores a stale selection after %s", async event => {
  row("done").onLongPress();
  if (event === "blur") state.focused = false;
  if (event === "workspace") state.workspace.currentWorkspaceId = "other";
  if (event === "recycle") state.cleanup();
  await state.menu.mock.calls[0][1](0);
  expect(state.navigate).not.toHaveBeenCalled();
  expect(state.update).not.toHaveBeenCalled();
});
