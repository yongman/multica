// @vitest-environment node
import {
  MutationObserver,
  onlineManager,
  QueryObserver,
  type FetchQueryOptions,
  type QueryKey,
} from "@tanstack/react-query";
import type { Issue } from "@multica/core/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/data/api";
import { queryClient as client } from "@/data/query-client";
import { wakeupIssueSearchOptions } from "@/data/queries/automation";
import { issueGroupQuery, issueGroupRowsOptions } from "@/data/queries/issue-groups";
import {
  childIssuesOptions,
  issueDetailOptions,
  issueKeys,
  issueListOptions,
  searchIssues,
} from "@/data/queries/issues";
import { myIssueListOptions } from "@/data/queries/my-issues";
import { projectIssuesOptions } from "@/data/queries/projects";
import { invalidateSessionEpoch } from "@/data/session-epoch";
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
  api: {
    getIssue: vi.fn(), updateIssue: vi.fn(), listIssues: vi.fn(), listIssueRows: vi.fn(),
    listChildIssues: vi.fn(), searchIssues: vi.fn(), automationData: vi.fn(),
  },
}));
vi.mock("@/data/auth-store", () => ({ useAuthStore: vi.fn() }));
const scope = vi.hoisted(() => ({ currentWorkspaceId: "workspace-1", currentWorkspaceSlug: "demo" }));
vi.mock("@/data/workspace-store", () => {
  const getState = () => scope;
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
  revision: 1, assignee_id: "user-1", assignee_type: "member", position: 10,
  project_id: "project-1", parent_issue_id: "parent",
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
  scope.currentWorkspaceId = workspace;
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
  onlineManager.setOnline(true);
  vi.useRealTimers();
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

describe.each([false, true])("offline status selection (evicted=%s)", (evicted) => {
  it.each(["no reopen", "children", "workspace WS"])("restores status and labels after %s", async (source) => {
    vi.useFakeTimers({ shouldClearNativeTimers: true });
    const labels = [{
      id: "label-1", workspace_id: workspace, name: "Mobile", color: "#12ab34",
      created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
    }];
    // Only the child list or the workspace subscription can see the reopening.
    client.setQueryData(assigned.queryKey, []);
    client.setQueryData(all.queryKey, []);
    vi.mocked(api.listIssues).mockResolvedValue({ issues: [], total: 0 });
    client.setQueryData(detail.queryKey, { ...initial, labels });
    const leave = useIssueScreen();
    const write = Promise.withResolvers<Issue>();
    vi.mocked(api.updateIssue).mockReturnValueOnce(write.promise);
    const full = { ...(source === "no reopen" ? done : reopened), labels };
    vi.mocked(api.getIssue).mockResolvedValue(full);

    onlineManager.setOnline(false);
    const saving = useUpdateIssue(initial.id).mutateAsync({ status: "done" });
    await vi.advanceTimersByTimeAsync(0);
    expect(client.getQueryData(detail.queryKey)).toMatchObject({ status: "done", revision: 1 });
    expect(api.updateIssue).not.toHaveBeenCalled();
    leave();
    await vi.advanceTimersByTimeAsync(evicted ? 10 * 60_000 + 1 : 30_000);
    expect(client.getQueryState(detail.queryKey) === undefined).toBe(evicted);
    expect(client.isMutating()).toBe(1);

    onlineManager.setOnline(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(api.updateIssue).toHaveBeenCalledOnce();
    if (source === "children") expect(await children(reopened)).toEqual(reopened);
    if (source === "workspace WS") broadcast(reopened);
    write.resolve(done);
    await saving;
    expect(api.getIssue).not.toHaveBeenCalled();
    if (evicted) expect(client.getQueryState(detail.queryKey)).toBeUndefined();

    const leaveAgain = useIssueScreen();
    await vi.advanceTimersByTimeAsync(0);
    expect(client.getQueryData(detail.queryKey)).toEqual(full);
    leaveAgain();
    useIssueScreen();
    expect(api.getIssue).toHaveBeenCalledTimes(evicted || source !== "no reopen" ? 1 : 0);
  });
});

it.each([
  { active: false, replacement: initial },
  { active: true, replacement: done },
])("refreshes a replacement detail even if the PUT matches it (active=$active)", async ({ active, replacement }) => {
  const finish = await startCompletion();
  client.removeQueries({ queryKey: detail.queryKey, exact: true });
  client.setQueryData(detail.queryKey, replacement);
  if (active) useIssueScreen();
  await finish();
  if (!active) {
    expect(client.getQueryState(detail.queryKey)).toMatchObject({ data: replacement, isInvalidated: true });
    expect(api.getIssue).not.toHaveBeenCalled();
    useIssueScreen();
  }
  await vi.waitFor(() => expect(client.getQueryData(detail.queryKey)).toEqual(reopened));
  expect(api.getIssue).toHaveBeenCalledOnce();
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

// Each case learns about the reopening from one HTTP response. The workspace
// and Assigned lists still hold the matching v2 echo when that response arrives.
function flatList<TKey extends QueryKey>(options: FetchQueryOptions<Issue[], Error, Issue[], TKey>) {
  return async (issue: Issue) => {
    vi.mocked(api.listIssues).mockResolvedValueOnce({ issues: [issue], total: 1 });
    return (await client.fetchQuery({ ...options, staleTime: 0 }))[0];
  };
}

function groupPage(projectId?: string) {
  const query = issueGroupQuery({ projectId });
  return async (issue: Issue) => {
    const groupKey = `status:${issue.status}`;
    vi.mocked(api.listIssueRows).mockResolvedValueOnce({
      query_fingerprint: "snapshot", group_key: groupKey, parent_id: null,
      total: 31, branch_total: 31, next_cursor: null,
      rows: [{ issue, direct_child_count: 0 }],
    });
    const page = await client.fetchQuery(issueGroupRowsOptions(workspace, query, groupKey, 1, "tail"));
    return page.rows[0]?.issue;
  };
}

function search(includeClosed: boolean) {
  return async (issue: Issue) => {
    vi.mocked(api.searchIssues).mockResolvedValueOnce({ issues: [{ ...issue, match_source: "title" }] });
    const params = { q: "review", include_closed: includeClosed, limit: includeClosed ? 20 : 8 };
    return (await searchIssues(client, workspace, params, new AbortController().signal)).issues[0];
  };
}

async function children(issue: Issue) {
  vi.mocked(api.listChildIssues).mockResolvedValueOnce({ issues: [issue] });
  return (await client.fetchQuery(childIssuesOptions(workspace, "parent")))[0];
}

async function wakeupSearch(issue: Issue) {
  vi.mocked(api.automationData).mockResolvedValueOnce({ issues: [{ ...issue, match_source: "title" }] });
  return (await client.fetchQuery(wakeupIssueSearchOptions(workspace, "review"))).issues[0];
}

describe.each([
  ["workspace list", flatList(all)],
  ["project list", flatList(projectIssuesOptions(workspace, "project-1"))],
  ["Assigned", flatList(assigned)],
  ["Created", flatList(myIssueListOptions(workspace, "created", { created_by_user_id: "user-1" }))],
  ["Agents", flatList(myIssueListOptions(workspace, "agents", { involves_user_id: "user-1" }))],
  ["workspace group", groupPage()],
  ["project group", groupPage("project-1")],
  ["children", children],
  ["global search", search(true)],
  ["mention search", search(false)],
  ["wakeup search", wakeupSearch],
] as const)("%s HTTP results", (_name, read) => {
  it.each(["initial", "return"])("keeps v3 pending when a late v2 event precedes leaving the %s visit", async (visit) => {
    const leave = useIssueScreen();
    const finish = await startCompletion();
    if (visit === "return") leave();

    const slowRead = Promise.withResolvers<Issue>();
    vi.mocked(api.getIssue).mockReturnValueOnce(slowRead.promise);
    expect(await read(reopened)).toMatchObject(reopened);
    const interrupt = visit === "return" ? useIssueScreen() : leave;
    await vi.waitFor(() => expect(api.getIssue).toHaveBeenCalledOnce());
    const signal = vi.mocked(api.getIssue).mock.calls[0][1]?.signal;
    const pending = client.getQueryData(detail.queryKey);
    broadcast(done);
    expect(client.getQueryData(detail.queryKey)).toBe(pending);
    expect(client.getQueryState(detail.queryKey)?.isInvalidated).toBe(true);
    interrupt();
    expect(signal?.aborted).toBe(true);
    expect(client.getQueryState(detail.queryKey)?.isInvalidated).toBe(true);
    slowRead.resolve(reopened);
    await finish();
    expect(client.getQueryState(detail.queryKey)?.isInvalidated).toBe(true);
    expect(api.getIssue).toHaveBeenCalledOnce();

    const leaveAgain = useIssueScreen();
    await vi.waitFor(() => expect(client.getQueryState(detail.queryKey)).toMatchObject({
      data: reopened, isInvalidated: false,
    }));
    leaveAgain();
    useIssueScreen();
    expect(api.getIssue).toHaveBeenCalledTimes(2);
  });

  it.each(["before read", "before return", "after return"])("opens v3 when the PUT resolves %s", async (order) => {
    const leave = useIssueScreen();
    const finish = await startCompletion();
    broadcast(done);
    leave();
    if (order === "before read") await finish();

    expect(await read(reopened)).toMatchObject(reopened);
    if (order === "before return") await finish();
    expect(client.getQueryState(detail.queryKey)).toMatchObject({ data: done, isInvalidated: true });
    expect(api.getIssue).not.toHaveBeenCalled();
    useIssueScreen();
    if (order === "after return") await finish();
    await vi.waitFor(() => expect(client.isFetching()).toBe(0));
    expect(client.getQueryState(detail.queryKey)).toMatchObject({ data: reopened, isInvalidated: false });
  });

  it("refreshes an active detail and keeps its full description", async () => {
    const full = { ...reopened, description: "Full description" };
    vi.mocked(api.getIssue).mockResolvedValue(full);
    useIssueScreen();
    await read(reopened);
    await vi.waitFor(() => expect(client.getQueryData(detail.queryKey)).toEqual(full));
    expect(api.getIssue).toHaveBeenCalledOnce();
  });

  it.each([
    { row: initial, echo: false }, { row: initial, echo: true },
    { row: done, echo: false }, { row: done, echo: true },
  ])("reuses the detail for v$row.revision (echo=$echo)", async ({ row, echo }) => {
    const leave = useIssueScreen();
    const finish = await startCompletion();
    if (echo) broadcast(done);
    leave();
    await finish();
    expect(await read(row)).toMatchObject(row);
    expect(client.getQueryState(detail.queryKey)?.isInvalidated).toBe(false);
    useIssueScreen();
    expect(client.getQueryData(detail.queryKey)).toEqual(done);
    expect(api.getIssue).not.toHaveBeenCalled();
    const requests = [
      api.listIssues, api.listIssueRows, api.listChildIssues, api.searchIssues, api.automationData,
    ];
    expect(requests.reduce((count, request) => count + vi.mocked(request).mock.calls.length, 0)).toBe(1);
  });
});

it("keeps the highest revision pending through a lower row and a stale detail response", async () => {
  await children(reopened);
  await search(true)(done);
  vi.mocked(api.getIssue).mockResolvedValueOnce(done);
  const leave = useIssueScreen();
  await vi.waitFor(() => expect(client.isFetching()).toBe(0));
  expect(client.getQueryState(detail.queryKey)?.isInvalidated).toBe(true);
  leave();
  useIssueScreen();
  await vi.waitFor(() => expect(client.getQueryState(detail.queryKey)).toMatchObject({
    data: reopened, isInvalidated: false,
  }));
  expect(api.getIssue).toHaveBeenCalledTimes(2);
});

it.each(["WS", "PUT"])("requires a full read at the newer %s revision after a stale GET", async (source) => {
  await children(reopened);
  const updated = { ...reopened, revision: 4, title: "Updated" };
  if (source === "PUT") {
    vi.mocked(api.updateIssue).mockResolvedValueOnce(updated);
    await useUpdateIssue(initial.id).mutateAsync({ title: updated.title });
  }
  const slowRead = Promise.withResolvers<Issue>();
  vi.mocked(api.getIssue).mockReturnValueOnce(slowRead.promise);
  const leave = useIssueScreen();
  if (source === "WS") broadcast(updated);
  expect(client.getQueryState(detail.queryKey)).toMatchObject({ data: updated, isInvalidated: true });
  slowRead.resolve(reopened);
  await vi.waitFor(() => expect(client.isFetching()).toBe(0));
  expect(client.getQueryState(detail.queryKey)).toMatchObject({ data: updated, isInvalidated: true });
  leave();

  const full = { ...updated, description: "Full description" };
  vi.mocked(api.getIssue).mockResolvedValue(full);
  useIssueScreen();
  await vi.waitFor(() => expect(client.getQueryState(detail.queryKey)).toMatchObject({
    data: full, isInvalidated: false,
  }));
  expect(api.getIssue).toHaveBeenCalledTimes(2);
});

it("forgets a pending revision when the detail query is removed", async () => {
  await children(reopened);
  client.removeQueries({ queryKey: detail.queryKey, exact: true });
  client.setQueryData(detail.queryKey, initial);
  useIssueScreen();
  broadcast(done);
  expect(client.getQueryState(detail.queryKey)).toMatchObject({ data: done, isInvalidated: false });
  expect(api.getIssue).not.toHaveBeenCalled();
});

it("ignores children from another workspace, unversioned rows and uncached issues", async () => {
  const other = issueKeys.detail("other", initial.id);
  client.setQueryData(other, { ...initial, workspace_id: "other" });
  vi.mocked(api.listChildIssues).mockResolvedValueOnce({ issues: [
    { ...reopened, workspace_id: "other" },
    { ...reopened, revision: undefined },
    { ...reopened, id: "uncached" },
  ] });
  await client.fetchQuery(childIssuesOptions(workspace, "parent"));
  expect(client.getQueryState(detail.queryKey)?.isInvalidated).toBe(false);
  expect(client.getQueryState(other)?.isInvalidated).toBe(false);
  expect(client.getQueryState(issueKeys.detail(workspace, "uncached"))).toBeUndefined();
  expect(api.getIssue).not.toHaveBeenCalled();
});

it.each(["workspace", "session", "cancel"])("ignores children returned after a %s change", async (change) => {
  const options = childIssuesOptions(workspace, "parent");
  vi.mocked(api.listChildIssues).mockImplementationOnce(async () => {
    if (change === "workspace") scope.currentWorkspaceId = "other";
    if (change === "session") invalidateSessionEpoch();
    if (change === "cancel") await client.cancelQueries({ queryKey: options.queryKey });
    return { issues: [reopened] };
  });
  await expect(client.fetchQuery({ ...options, retry: false })).rejects.toThrow();
  expect(client.getQueryState(detail.queryKey)?.isInvalidated).toBe(false);
  expect(api.getIssue).not.toHaveBeenCalled();
});

it("ignores a newer row on a rejected group page", async () => {
  vi.mocked(api.listIssueRows).mockResolvedValueOnce({
    query_fingerprint: "snapshot", group_key: "status:in_progress", parent_id: null,
    total: 31, branch_total: 31, next_cursor: "tail",
    rows: [{ issue: reopened, direct_child_count: 0 }],
  });
  const page = issueGroupRowsOptions(workspace, issueGroupQuery(), "status:in_progress", 1, "tail");
  await expect(client.fetchQuery(page)).rejects.toThrow();
  expect(client.getQueryState(detail.queryKey)?.isInvalidated).toBe(false);
  expect(api.getIssue).not.toHaveBeenCalled();
});

it.each(["workspace", "session", "abort"])("ignores a late search after a %s change", async (change) => {
  const controller = new AbortController();
  vi.mocked(api.searchIssues).mockImplementationOnce(async () => {
    if (change === "workspace") scope.currentWorkspaceId = "other";
    if (change === "session") invalidateSessionEpoch();
    if (change === "abort") controller.abort();
    return { issues: [{ ...reopened, match_source: "title" }] };
  });
  await expect(searchIssues(client, workspace, { q: "review" }, controller.signal)).rejects.toThrow();
  expect(client.getQueryState(detail.queryKey)?.isInvalidated).toBe(false);
  expect(api.getIssue).not.toHaveBeenCalled();
});
