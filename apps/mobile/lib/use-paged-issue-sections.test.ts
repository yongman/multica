// @vitest-environment node
import type { QueryClient, QueryObserver, QueriesObserver } from "@tanstack/react-query";
import { hashKey } from "@tanstack/react-query";
import type { Issue, IssueTableQuerySpec, IssueTableRowsResponse } from "@multica/core/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/data/api";
import { useWorkspaceStore } from "@/data/workspace-store";
import { issueGroupQuery } from "@/data/queries/issue-groups";
import { updateIssueGroups } from "@/data/realtime/issue-group-refresh";
import { usePagedIssueSections } from "./use-paged-issue-sections";

// Exercise hook callbacks against real Query observers and caches. This is a
// headless request/state test; it does not simulate native layout or rendering.
const runner = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  client: null as QueryClient | null,
  counts: null as QueryObserver | null,
  pages: null as QueriesObserver | null,
  cleanups: [] as (() => void)[],
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = runner.cursor++;
    if (!(index in runner.slots)) runner.slots[index] = initial;
    return [runner.slots[index], (update: unknown) => {
      runner.slots[index] = typeof update === "function" ? update(runner.slots[index]) : update;
    }];
  },
}));
vi.mock("@tanstack/react-query", async (original) => {
  const actual = await original<typeof import("@tanstack/react-query")>();
  return {
    ...actual,
    useQuery: (options: Parameters<QueryObserver["setOptions"]>[0]) => {
      const defaults = runner.client!.defaultQueryOptions(options);
      if (!runner.counts) {
        runner.counts = new actual.QueryObserver(runner.client!, defaults);
        runner.cleanups.push(runner.counts.subscribe(() => {}));
      } else runner.counts.setOptions(defaults);
      return runner.counts.getOptimisticResult(defaults);
    },
    useQueries: ({ queries }: { queries: Parameters<QueriesObserver["setQueries"]>[0] }) => {
      const options = queries.map((query) => ({
        ...runner.client!.defaultQueryOptions(query),
        _optimisticResults: "optimistic" as const,
      }));
      if (!runner.pages) {
        runner.pages = new actual.QueriesObserver(runner.client!, options);
        runner.cleanups.push(runner.pages.subscribe(() => {}));
      }
      const [result] = runner.pages.getOptimisticResult(options, undefined);
      runner.pages.setQueries(options);
      return result;
    },
  };
});
vi.mock("@/data/api", () => ({
  api: { listIssueGroups: vi.fn(), listIssueRows: vi.fn() },
}));
vi.mock("expo-secure-store", () => ({
  getItemAsync: async () => null,
  setItemAsync: async () => {},
  deleteItemAsync: async () => {},
}));

let issues: Issue[];
function task(id: string, status: string, projectId = "project-a"): Issue {
  return {
    id, status, project_id: projectId, workspace_id: "ws", priority: "none",
    assignee_type: "member", assignee_id: "person", position: Number(id.split("-").at(-1)),
    title: id, revision: 1,
  } as Issue;
}
function matching(query: IssueTableQuerySpec) {
  const scope = query.scope;
  return issues.filter((issue) =>
    (scope.kind !== "project" || scope.project_id === issue.project_id) &&
    (!query.filters.statuses?.length || query.filters.statuses.includes(issue.status)) &&
    (!query.filters.priorities?.length || query.filters.priorities.includes(issue.priority)));
}
function render(query = issueGroupQuery()) {
  runner.cursor = 0;
  return usePagedIssueSections("ws", query, []);
}
function section(status: string, query = issueGroupQuery()) {
  return render(query).sections.find((entry) => entry.status === status)!;
}
async function settled(query = issueGroupQuery()) {
  await vi.waitFor(() => {
    const result = render(query);
    expect(result.isLoading).toBe(false);
    expect(result.error).toBeNull();
    expect(result.sections.some((entry) => entry.isFetching)).toBe(false);
  });
  return render(query);
}
function rowRequests() {
  return vi.mocked(api.listIssueRows).mock.calls.map(([request]) => request);
}

beforeEach(async () => {
  vi.clearAllMocks();
  useWorkspaceStore.setState({ currentWorkspaceId: "ws", currentWorkspaceSlug: "demo" });
  runner.client = new (await import("@tanstack/react-query")).QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
  });
  issues = [
    task("todo-0", "todo"),
    ...Array.from({ length: 95 }, (_, index) => task(`done-${index}`, "done")),
    ...Array.from({ length: 73 }, (_, index) => task(`cancelled-${index}`, "cancelled")),
    task("other-0", "cancelled", "project-b"),
  ];
  vi.mocked(api.listIssueGroups).mockImplementation(async ({ query }) => {
    const selected = matching(query);
    const statuses = [...new Set(selected.map((issue) => issue.status))];
    return {
      query_fingerprint: hashKey([query]), next_cursor: null, total: selected.length,
      groups: statuses.map((status) => ({
        key: `status:${status}`, value: { kind: "status" as const, status },
        count: selected.filter((issue) => issue.status === status).length,
      })),
    };
  });
  vi.mocked(api.listIssueRows).mockImplementation(async ({ query, group_key, page }) => {
    const selected = matching(query).filter((issue) => `status:${issue.status}` === group_key);
    const offset = Number(page?.cursor ?? 0);
    const limit = page?.limit ?? 30;
    return {
      query_fingerprint: hashKey([query]), group_key, parent_id: null,
      total: selected.length, branch_total: selected.length,
      rows: selected.slice(offset, offset + limit).map((issue) => ({ issue, direct_child_count: 0 })),
      next_cursor: selected.length > offset + limit ? String(offset + limit) : null,
    };
  });
});
afterEach(() => {
  for (const cleanup of runner.cleanups) cleanup();
  runner.client?.clear();
  Object.assign(runner, { slots: [], cursor: 0, client: null, counts: null, pages: null, cleanups: [] });
});

describe.each([
  ["workspace", issueGroupQuery()],
  ["project", issueGroupQuery({ projectId: "project-a" })],
] as const)("%s issue sections", (_name, query) => {
  it("keeps done and cancelled count-only on first load, including very large histories", async () => {
    issues.push(...Array.from({ length: 5_000 }, (_, index) => task(`history-${index}`, "done")));
    const result = await settled(query);
    for (const status of ["done", "cancelled"]) {
      expect(section(status, query)).toMatchObject({
        expanded: false, data: [], count: matching(query).filter((issue) => issue.status === status).length,
      });
    }
    expect(result.sections.find((entry) => entry.status === "todo")?.data).toHaveLength(1);
    expect(rowRequests().map((request) => request.group_key)).toEqual(["status:todo"]);
  });

  it.each(["done", "cancelled"])("loads %s in explicit batches and reuses pages on reopening", async (status) => {
    await settled(query);
    render(query).toggleSection(status);
    await settled(query);
    expect(section(status, query).data).toHaveLength(30);
    expect(section(status, query).hasMore).toBe(true);
    expect(rowRequests().filter((request) => request.group_key === `status:${status}`)).toHaveLength(1);
    // Repeated taps from the same rendered button cannot enqueue the tail twice.
    const first = section(status, query);
    first.loadMore();
    first.loadMore();
    await settled(query);
    expect(section(status, query).data).toHaveLength(60);
    const calls = rowRequests().length;
    render(query).toggleSection(status);
    expect(section(status, query).data).toEqual([]);
    expect(section(status, query).count).toBe(matching(query).filter((issue) => issue.status === status).length);
    render(query).toggleSection(status);
    await settled(query);
    expect(section(status, query).data).toHaveLength(60);
    expect(rowRequests()).toHaveLength(calls);
    while (section(status, query).hasMore) {
      section(status, query).loadMore();
      await settled(query);
    }
    const final = section(status, query);
    expect(final.data).toHaveLength(final.count);
    expect(new Set(final.data.map((issue) => issue.id)).size).toBe(final.count);
    expect(rowRequests().filter((request) => request.group_key === `status:${status}`)
      .map((request) => request.page)).toEqual(
      Array.from({ length: Math.ceil(final.count / 30) }, (_, index) => ({
        limit: 30, cursor: index === 0 ? null : String(index * 30),
      })),
    );
  });

  it("retries a failed tail without discarding its head or fetching a folded sibling", async () => {
    await settled(query);
    render(query).toggleSection("cancelled");
    await settled(query);
    vi.mocked(api.listIssueRows).mockRejectedValueOnce(new Error("Offline"));
    section("cancelled", query).loadMore();
    await settled(query);
    expect(section("cancelled", query)).toMatchObject({ data: expect.any(Array), error: new Error("Offline") });
    expect(section("cancelled", query).data).toHaveLength(30);
    section("cancelled", query).retry();
    await settled(query);
    expect(section("cancelled", query).error).toBeUndefined();
    expect(section("cancelled", query).data).toHaveLength(60);
    expect(rowRequests().some((request) => request.group_key === "status:done")).toBe(false);
  });

  it("restarts expanded branches after refresh while folded branches only update counts", async () => {
    await settled(query);
    render(query).toggleSection("cancelled");
    await settled(query);
    section("cancelled", query).loadMore();
    await settled(query);
    issues = issues.filter((issue) => issue.id !== "cancelled-0");
    issues.push(task("done-new", "done"));
    vi.mocked(api.listIssueRows).mockClear();
    await render(query).refetch();
    await settled(query);
    expect(section("cancelled", query).error).toBeUndefined();
    expect(section("cancelled", query).data).toHaveLength(30);
    expect(section("cancelled", query).data.some((issue) => issue.id === "cancelled-0")).toBe(false);
    expect(section("cancelled", query).count).toBe(matching(query).filter((issue) => issue.status === "cancelled").length);
    expect(section("done", query)).toMatchObject({ count: 96, expanded: false, data: [] });
    expect(rowRequests().map((request) => request.page?.cursor)).toEqual([null, null]);
  });

  it("never displays a realtime status move under the old branch while counts refresh", async () => {
    await settled(query);
    const moved = { ...issues[0]!, status: "cancelled", revision: 2 };
    let complete!: (value: Awaited<ReturnType<typeof api.listIssueGroups>>) => void;
    vi.mocked(api.listIssueGroups).mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    issues[0] = moved;
    const refresh = updateIssueGroups(runner.client!, "ws", moved, { membershipChanged: true });
    await vi.waitFor(() => expect(complete).toBeTypeOf("function"));
    expect(section("todo", query).data).toEqual([]);
    complete({
      query_fingerprint: hashKey([query]), next_cursor: null, total: matching(query).length,
      groups: ["done", "cancelled"].map((status) => ({
        key: `status:${status}`, value: { kind: "status", status },
        count: matching(query).filter((issue) => issue.status === status).length,
      })),
    });
    await refresh;
    await settled(query);
    expect(section("todo", query)).toBeUndefined();
    expect(section("cancelled", query).data).toEqual([]);
    expect(rowRequests().map((request) => request.group_key)).toEqual(["status:todo"]);
  });

  it("handles an empty result and a failed initial count with retry", async () => {
    issues = [];
    vi.mocked(api.listIssueGroups).mockRejectedValueOnce(new Error("Offline"));
    await vi.waitFor(() => expect(render(query).error?.message).toBe("Offline"));
    expect(rowRequests()).toEqual([]);
    await render(query).refetch();
    const result = await settled(query);
    expect(result.sections).toEqual([]);
    expect(result.total).toBe(0);
    expect(rowRequests()).toEqual([]);
  });
});

it("keeps project and filter scopes independent when an old row response arrives late", async () => {
  const a = issueGroupQuery({ projectId: "project-a" });
  const b = issueGroupQuery({ projectId: "project-b" });
  await settled(a);
  let complete!: (value: IssueTableRowsResponse) => void;
  const respond = vi.mocked(api.listIssueRows).getMockImplementation()!;
  vi.mocked(api.listIssueRows).mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
  render(a).toggleSection("cancelled");
  render(a);
  await vi.waitFor(() => expect(complete).toBeTypeOf("function"));
  await settled(b);
  expect(section("cancelled", b)).toMatchObject({ count: 1, data: [], expanded: false });
  complete(await respond({
    query: a, group: { kind: "status" }, group_key: "status:cancelled",
    hierarchy: { enabled: false }, parent_id: null, page: { limit: 30, cursor: null },
  }));
  await settled(b);
  expect(section("cancelled", b).data).toEqual([]);
  render(b).toggleSection("cancelled");
  await settled(b);
  expect(section("cancelled", b).data.map((issue) => issue.id)).toEqual(["other-0"]);
  const filtered = issueGroupQuery({ projectId: "project-a", statuses: ["done"] });
  await settled(filtered);
  expect(render(filtered).sections.map((entry) => entry.status)).toEqual(["done"]);
  expect(section("done", filtered)).toMatchObject({ count: 95, data: [], expanded: false });
});
