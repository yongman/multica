// @vitest-environment node
import { MutationObserver, QueryObserver } from "@tanstack/react-query";
import type { Issue } from "@multica/core/types";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "@/data/api";
import { queryClient as client } from "@/data/query-client";
import { issueDetailOptions, issueKeys, issueListOptions } from "@/data/queries/issues";
import { myIssueListOptions } from "@/data/queries/my-issues";
import { patchIssueLabels } from "@/data/realtime/issue-ws-updaters";
import { useIssueRealtime } from "@/data/realtime/use-issue-realtime";
import { useIssuesRealtime } from "@/data/realtime/use-issues-realtime";
import { useMyIssuesRealtime } from "@/data/realtime/use-my-issues-realtime";
import type { WSSubscriptionSetup } from "@/lib/use-ws-subscriptions";
import { useUpdateIssue } from "./issues";

vi.mock("react-native", () => ({
  AppState: { addEventListener: () => ({ remove() {} }) },
}));
vi.mock("@react-native-community/netinfo", () => ({
  default: { addEventListener: () => () => {} },
}));
vi.mock("@tanstack/react-query", async (original) => {
  const actual = await original<typeof import("@tanstack/react-query")>();
  return {
    ...actual,
    useQueryClient: () => client,
    useMutation(options: ConstructorParameters<typeof MutationObserver>[1]) {
      const mutation = new actual.MutationObserver(client, options);
      const stop = mutation.subscribe(() => {});
      return {
        mutateAsync(variables: unknown) {
          const saving = mutation.mutate(variables);
          stop(); // The native picker closes on selection.
          return saving;
        },
      };
    },
  };
});
vi.mock("@/data/api", () => ({
  api: { getIssue: vi.fn(), listIssues: vi.fn(), updateIssue: vi.fn() },
}));
vi.mock("@/data/auth-store", () => ({ useAuthStore: vi.fn() }));
vi.mock("@/data/workspace-store", () => {
  const getState = () => ({ currentWorkspaceId: "workspace-1" });
  return {
    useWorkspaceStore: Object.assign(
      (select: (state: ReturnType<typeof getState>) => unknown) => select(getState()),
      { getState },
    ),
  };
});
vi.mock("@/lib/use-ws-subscriptions", () => ({
  useWSSubscriptions: (setup: WSSubscriptionSetup) => {
    const stops = setup(socket as unknown as Parameters<WSSubscriptionSetup>[0], workspace);
    if (stops) cleanup.push(...stops);
  },
}));

const workspace = "workspace-1";
const initial = {
  id: "issue-1", workspace_id: workspace, status: "in_review", status_category: "started",
  revision: 1, assignee_id: "user-1", assignee_type: "member", position: 10, project_id: null,
} as Issue;
const done = { ...initial, status: "done", status_category: "done", revision: 2 } as Issue;
const reopened = { ...initial, status: "in_progress", revision: 3 } as Issue;
const detail = issueDetailOptions(workspace, initial.id);
const assigned = myIssueListOptions(workspace, "assigned", { assignee_id: "user-1" });
const all = issueListOptions(workspace);
const cleanup: (() => void)[] = [];
type Listener = (event: { issue: Issue; status_changed: boolean }) => void;
const listeners = new Set<Listener>();
const socket = {
  on(name: string, listener: Listener) {
    if (name === "issue:updated") listeners.add(listener);
    return () => listeners.delete(listener);
  },
  onReconnect: () => () => {},
};

function useIssueScreen() {
  const start = cleanup.length;
  const observer = new QueryObserver(client, detail);
  cleanup.push(observer.subscribe(() => {}));
  useIssueRealtime(initial.id);
  return () => cleanup.splice(start).forEach((stop) => stop());
}

function broadcast(issue: Issue) {
  for (const listener of listeners) listener({ issue, status_changed: true });
}

beforeEach(() => {
  vi.resetAllMocks();
  client.mount();
  client.setQueryData(detail.queryKey, initial);
  client.setQueryData(assigned.queryKey, [initial]);
  client.setQueryData(all.queryKey, [initial]);
  // The Assigned tab is open. The workspace list is cached in the background.
  cleanup.push(new QueryObserver(client, assigned).subscribe(() => {}));
  useIssuesRealtime();
  useMyIssuesRealtime();
  vi.mocked(api.getIssue).mockResolvedValue(reopened);
  vi.mocked(api.listIssues).mockResolvedValue({ issues: [reopened], total: 1 });
});

afterEach(() => {
  cleanup.splice(0).forEach((stop) => stop());
  client.unmount();
  client.clear();
  expect(listeners.size).toBe(0);
});

async function startCompletion() {
  const write = Promise.withResolvers<Issue>();
  const started = Promise.withResolvers<void>();
  vi.mocked(api.updateIssue).mockImplementationOnce(() => {
    started.resolve();
    return write.promise;
  });
  const saving = useUpdateIssue(initial.id).mutateAsync({ status: "done" });
  await started.promise;
  expect(client.getQueryData(detail.queryKey)).toMatchObject({ status: "done", revision: 1 });
  return async () => {
    write.resolve(done);
    await saving;
  };
}

async function expectReopened() {
  await vi.waitFor(() => expect(client.isFetching()).toBe(0));
  for (const query of client.getQueryCache().getAll()) expect(query.state.error).toBeNull();
  expect(client.getQueryData(assigned.queryKey)).toEqual([reopened]);
  expect(client.getQueryData(all.queryKey)).toEqual([reopened]);
  expect(client.getQueryState(detail.queryKey)).toMatchObject({ data: reopened, isInvalidated: false });
}

it.each(["before", "after", "stay"])("reconciles a reopening during a delayed PUT (%s)", async (order) => {
  const leave = useIssueScreen();
  const finish = await startCompletion();
  broadcast(done);
  expect(client.getQueryData(detail.queryKey)).toEqual(done);
  if (order !== "stay") leave();
  broadcast(reopened);
  expect(client.getQueryData(assigned.queryKey)).toEqual([reopened]);
  expect(client.getQueryData(all.queryKey)).toEqual([reopened]);

  if (order === "before") useIssueScreen();
  await finish();
  if (order === "after") useIssueScreen();
  await expectReopened();
});

it.each([false, true])("reuses confirmed detail and both lists on return (echo=%s)", async (echo) => {
  cleanup.push(new QueryObserver(client, all).subscribe(() => {}));
  const leave = useIssueScreen();
  const finish = await startCompletion();
  if (echo) broadcast(done);
  await finish();
  leave();
  useIssueScreen();
  expect(client.getQueryData(detail.queryKey)).toEqual(done);
  expect(client.getQueryData(assigned.queryKey)).toEqual([done]);
  expect(client.getQueryData(all.queryKey)).toEqual([done]);
  expect(api.getIssue).not.toHaveBeenCalled();
  expect(api.listIssues).not.toHaveBeenCalled();
});

it("ignores older and matching events while the detail screen is closed", async () => {
  const leave = useIssueScreen();
  broadcast(reopened);
  leave();
  broadcast(done);
  broadcast(reopened);
  useIssueScreen();
  await expectReopened();
  expect(api.getIssue).not.toHaveBeenCalled();
  expect(api.listIssues).not.toHaveBeenCalled();
});

it.each(["active", "inactive"])("checks cached list rows at settlement without a broadcast (%s)", async (state) => {
  const leave = useIssueScreen();
  const finish = await startCompletion();
  if (state === "inactive") leave();
  // Only one list learned about the reopening. Even an invalidated row
  // proves the detail is behind the server.
  client.setQueryData(all.queryKey, [reopened]);
  await client.invalidateQueries({ queryKey: all.queryKey, exact: true, refetchType: "none" });
  await finish();
  if (state === "inactive") {
    expect(client.getQueryState(detail.queryKey)?.isInvalidated).toBe(true);
    expect(api.getIssue).not.toHaveBeenCalled();
    useIssueScreen();
  }
  await expectReopened();
  expect(api.getIssue).toHaveBeenCalledOnce();
});

it.each(["broadcast", "list fetch"])("invalidates only the old detail after the PUT has settled (%s)", async (source) => {
  const leave = useIssueScreen();
  const finish = await startCompletion();
  await finish();
  leave();
  const otherIssue = issueKeys.detail(workspace, "other");
  const otherWorkspace = issueKeys.detail("other", initial.id);
  client.setQueryData(otherIssue, { ...initial, id: "other" });
  client.setQueryData(otherWorkspace, { ...initial, workspace_id: "other" });
  if (source === "broadcast") {
    broadcast(reopened);
  } else {
    await client.refetchQueries({ queryKey: assigned.queryKey, exact: true });
  }
  expect(client.getQueryState(detail.queryKey)?.isInvalidated).toBe(true);
  expect(client.getQueryState(otherIssue)?.isInvalidated).toBe(false);
  expect(client.getQueryState(otherWorkspace)?.isInvalidated).toBe(false);
  expect(api.getIssue).not.toHaveBeenCalled();
  useIssueScreen();
  await vi.waitFor(() => expect(client.getQueryData(detail.queryKey)).toEqual(reopened));
  expect(api.getIssue).toHaveBeenCalledOnce();
});

it("refreshes an observer without a screen subscription when a newer event overtakes its read", async () => {
  const observer = new QueryObserver(client, detail);
  cleanup.push(observer.subscribe(() => {}));
  const old = Promise.withResolvers<Issue>();
  vi.mocked(api.getIssue).mockReturnValueOnce(old.promise);
  const pull = observer.refetch();
  broadcast(reopened);
  await vi.waitFor(() => expect(api.getIssue).toHaveBeenCalledTimes(2));
  old.resolve(initial);
  await pull;
  await expectReopened();
});

it("replaces an older detail pull only once when both lists are ahead at settlement", async () => {
  useIssueScreen();
  const finish = await startCompletion();
  const old = Promise.withResolvers<Issue>();
  vi.mocked(api.getIssue).mockReturnValueOnce(old.promise);
  const pull = client.refetchQueries({ queryKey: detail.queryKey, exact: true });
  client.setQueryData(assigned.queryKey, [reopened]);
  client.setQueryData(all.queryKey, [reopened]);
  await finish();
  old.resolve(initial);
  await pull;
  await expectReopened();
  expect(api.getIssue).toHaveBeenCalledTimes(2);
});

it("keeps a missed update stale through an older label event and a cancelled return", async () => {
  const leave = useIssueScreen();
  broadcast(done);
  leave();
  broadcast(reopened);
  patchIssueLabels(client, workspace, initial.id, [], done.revision);
  expect(client.getQueryState(detail.queryKey)?.isInvalidated).toBe(true);
  const old = Promise.withResolvers<Issue>();
  vi.mocked(api.getIssue).mockReturnValueOnce(old.promise);
  const leaveAgain = useIssueScreen();
  expect(api.getIssue).toHaveBeenCalledOnce();
  leaveAgain();
  old.resolve(done);
  useIssueScreen();
  await expectReopened();
  expect(api.getIssue).toHaveBeenCalledTimes(2);
});

it("fills in the description and comment count at the same revision", async () => {
  useIssueScreen();
  broadcast(reopened);
  const complete = { ...reopened, description: "Full description", comment_count: 7, labels: [] };
  vi.mocked(api.getIssue).mockResolvedValue(complete);
  await client.refetchQueries({ queryKey: detail.queryKey, exact: true });
  expect(client.getQueryData(detail.queryKey)).toEqual(complete);
});
