// @vitest-environment happy-dom
import { act, createElement, useEffect, useImperativeHandle, type ReactNode, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import type { Issue } from "@multica/core/types";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { host } from "./direct-chat-test-host";
import { api } from "./api";
import { issueKeys, issueListOptions } from "./queries/issues";
import { issueStatusKeys } from "./queries/issue-statuses";
import { EMPTY_ISSUE_FALLBACK } from "./schemas";
import { useWorkspaceStore } from "./workspace-store";

const wsId = "test";
const initial: Issue = {
  ...EMPTY_ISSUE_FALLBACK, id: host.issueId, workspace_id: wsId, identifier: "EX-1",
  status: "in_review", revision: 1,
};
const done: Issue = { ...initial, status: "done", status_category: "done", revision: 3 };
const timeline = { jumpToTop: vi.fn(), jumpToBottom: vi.fn() };
let routeId: string;
let guest: boolean;

vi.mock("./api", () => ({
  api: {
    getIssue: vi.fn(), updateIssue: vi.fn(), listIssues: vi.fn(),
    listTimeline: async () => [], listPins: async () => [], markIssueInboxRead: async () => {},
  },
}));
vi.mock("expo-clipboard", () => ({}));
vi.mock("@/lib/use-action-sheet", () => ({ useActionSheet: () => ({}) }));
vi.mock("@/lib/use-chat-layout", () => ({ useChatLayout: () => ({ layout: {} }) }));
vi.mock("@/lib/use-is-guest", () => ({ useIsGuest: () => guest }));
vi.mock("@/data/realtime/use-issue-realtime", () => ({ useIssueRealtime: vi.fn() }));
vi.mock("@/components/ui/actor-avatar", () => ({ ActorAvatarProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/issue/agent-header-badge", () => ({ AgentHeaderBadge: () => null }));
vi.mock("@/components/issue/inline-comment-composer", () => ({ InlineCommentComposer: () => null }));
vi.mock("@/components/issue/timeline-list", () => ({
  TimelineList({ ref }: { ref: Ref<typeof timeline> }) {
    useImperativeHandle(ref, () => timeline);
    return null;
  },
}));
vi.doMock("expo-router", () => ({
  useNavigation: () => ({}),
  useTheme: () => ({ colors: { text: "foreground" } }),
  useLocalSearchParams: () => ({ workspace: wsId, id: routeId }),
  useFocusEffect: (effect: () => void) => useEffect(effect, [effect]),
  Stack: { Screen: ({ options }: { options: { headerRight?: () => ReactNode } }) => options.headerRight?.() },
}));
vi.doUnmock("@/components/ui/icon-button");
vi.doMock("@expo/vector-icons", () => ({
  Ionicons: ({ name, color }: { name: string; color: string }) => createElement("i", { title: color }, name),
}));

const { default: IssueDetail } = await import("@/app/(app)/[workspace]/issue/[id]");
const { Alert } = await import("react-native");
const detail = issueKeys.detail(wsId, initial.id);
const button = () => document.getElementById("common:actions.done") as HTMLButtonElement;
let client: QueryClient;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  guest = false;
  routeId = initial.id;
  useWorkspaceStore.setState({ currentWorkspaceId: wsId, currentWorkspaceSlug: wsId });
  client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  client.setQueryData(detail, initial);
  client.setQueryData(issueStatusKeys.list(wsId), [
    { key: "checking", category: "started" }, { key: "shipped", category: "done" },
  ]);
  vi.mocked(api.getIssue).mockResolvedValue(initial);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function render() {
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(IssueDetail))));
}

async function flush() {
  // Query notifications are batched onto the next turn.
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}

it.each(["backlog", "todo", "in_progress", "blocked", "in_review", "checking"])(
  "completes %s once at the latest revision and refreshes detail and list", async status => {
    const issue = { ...initial, status };
    client.setQueryData(detail, issue);
    client.setQueryData(issueKeys.list(wsId), [issue]);
    const stop = new QueryObserver(client, issueListOptions(wsId)).subscribe(() => {});
    const write = Promise.withResolvers<Issue>();
    vi.mocked(api.getIssue).mockResolvedValueOnce({ ...issue, revision: 2 }).mockResolvedValue(done);
    vi.mocked(api.updateIssue).mockReturnValue(write.promise);
    vi.mocked(api.listIssues).mockResolvedValue({ issues: [done], total: 1 });
    await render();
    expect(button().textContent).toBe("checkmark");
    expect(button().querySelector("i")?.title).toBe("foreground");
    await act(async () => {
      button().click();
      button().click();
    });
    await flush();
    expect(api.getIssue).toHaveBeenCalledExactlyOnceWith(initial.id);
    expect(api.updateIssue).toHaveBeenCalledExactlyOnceWith(initial.id, { status: "done", expected_revision: 2 });
    expect(button().disabled).toBe(true);
    expect(button().textContent).toBe("hourglass-outline");
    expect(client.getQueryData(detail)).toEqual(issue);
    await act(async () => write.resolve(done));
    await flush();
    expect(button().textContent).toBe("checkmark");
    expect(button().disabled).toBe(true);
    expect(client.getQueryData(detail)).toEqual(done);
    expect(client.getQueryData(issueKeys.list(wsId))).toEqual([done]);
    stop();
  },
);

it.each(["done", "shipped", "cancelled", "unknown"])("keeps %s intact", async status => {
  client.setQueryData(detail, { ...initial, status });
  await render();
  expect(button().disabled).toBe(true);
  button().click();
  expect(api.getIssue).not.toHaveBeenCalled();
  expect(api.updateIssue).not.toHaveBeenCalled();
});

it("keeps both jumps available to guests without offering an edit", async () => {
  guest = true;
  await render();
  expect(button()).toBeNull();
  document.getElementById("detail.jump_top")!.click();
  document.getElementById("detail.jump_bottom")!.click();
  expect(timeline.jumpToTop).toHaveBeenCalledOnce();
  expect(timeline.jumpToBottom).toHaveBeenCalledOnce();
});

it("shows a rejected update and allows retry without reporting completion", async () => {
  vi.mocked(api.updateIssue).mockRejectedValueOnce(new Error("Status rejected"));
  await render();
  await act(async () => button().click());
  await flush();
  expect(Alert.alert).toHaveBeenCalledWith("form.save_failed", "Status rejected");
  expect(client.getQueryData(detail)).toEqual(initial);
  expect(button().disabled).toBe(false);
});

it("keeps Done busy across a remount and discards the previous screen's error", async () => {
  const write = Promise.withResolvers<Issue>();
  vi.mocked(api.updateIssue).mockReturnValue(write.promise);
  await render();
  await act(async () => button().click());
  await act(async () => root.render(null));
  await render();
  expect(button().disabled).toBe(true);
  button().click();
  expect(api.updateIssue).toHaveBeenCalledOnce();
  await act(async () => write.reject(new Error("Rejected")));
  await flush();
  expect(button().disabled).toBe(false);
  expect(Alert.alert).not.toHaveBeenCalled();
});

it.each(["success", "failure"])("isolates a late %s after navigating to another issue", async outcome => {
  const write = Promise.withResolvers<Issue>();
  vi.mocked(api.updateIssue).mockReturnValue(write.promise);
  await render();
  await act(async () => button().click());
  expect(api.updateIssue).toHaveBeenCalledOnce();
  routeId = "second";
  const other = { ...initial, id: routeId, identifier: "EX-2" };
  const otherKey = issueKeys.detail(wsId, routeId);
  client.setQueryData(otherKey, other);
  await render();
  expect(button().disabled).toBe(false);
  await act(async () => {
    if (outcome === "success") write.resolve(done);
    else write.reject(new Error("Rejected"));
  });
  await flush();
  expect(client.getQueryData(otherKey)).toEqual(other);
  expect(client.getQueryData(detail)).toEqual(outcome === "success" ? done : initial);
  expect(Alert.alert).not.toHaveBeenCalled();
});
