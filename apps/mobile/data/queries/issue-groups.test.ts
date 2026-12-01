// @vitest-environment node
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { IssueTableGroupsResponse } from "@multica/core/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/data/api";
import { issueGroupQuery, issueGroupsOptions, issueGroupRowsOptions } from "./issue-groups";
import { refreshIssueGroups } from "@/data/realtime/issue-group-refresh";
import { invalidateSessionEpoch } from "@/data/session-epoch";

vi.hoisted(() => { process.env.EXPO_PUBLIC_API_URL = "https://api.example.test"; });
const workspace = vi.hoisted(() => ({ currentWorkspaceId: "ws-a", currentWorkspaceSlug: "demo" }));
const initialize = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/data/workspace-store", () => ({
  getCurrentSlug: () => workspace.currentWorkspaceSlug,
  useWorkspaceStore: { getState: () => workspace },
}));
vi.mock("@/data/server-config-store", () => ({
  initializeServerConfig: initialize,
  getServerConfig: () => ({ apiUrl: "https://api.example.test" }),
  useServerConfigStore: { getState: () => ({ switching: false }) },
}));
vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  Networking: { clearCookies: (done: (cleared: boolean) => void) => done(false) },
}));
vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "0.1.6" } } }));
vi.mock("expo-secure-store", () => ({ getItemAsync: async () => null }));

const counts: IssueTableGroupsResponse = {
  query_fingerprint: "snapshot", total: 205, next_cursor: null,
  groups: [
    { key: "status:todo", value: { kind: "status", status: "todo" }, count: 5 },
    { key: "status:done", value: { kind: "status", status: "done" }, count: 200 },
  ],
};
const response = (cursor: string | null = null) => ({
  query_fingerprint: "snapshot", group_key: "status:done", parent_id: null,
  total: 200, branch_total: 200, rows: [], next_cursor: cursor,
});
function client() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
}
beforeEach(() => {
  workspace.currentWorkspaceId = "ws-a";
  workspace.currentWorkspaceSlug = "demo";
  initialize.mockReset();
  initialize.mockResolvedValue();
});
afterEach(() => vi.unstubAllGlobals());

describe.each([
  ["workspace", issueGroupQuery()],
  ["project", issueGroupQuery({ projectId: "project-a" })],
] as const)("%s grouped issue requests", (_name, query) => {
  it("loads counts without requesting rows, then requests only explicit cursor pages", async () => {
    const requests: { path: string; body: unknown }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      requests.push({ path: new URL(url).pathname, body: JSON.parse(init.body as string) });
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(init.headers).toMatchObject({ "X-Workspace-Slug": "demo" });
      const body = JSON.parse(init.body as string);
      return Response.json(url.endsWith("/groups") ? counts : response(body.page.cursor ? null : "next-page"));
    }));
    const qc = client();
    expect(await qc.fetchQuery(issueGroupsOptions("ws-a", query))).toEqual({
      groups: counts.groups, total: 205, generation: 1,
    });
    expect(requests.map((request) => request.path)).toEqual(["/api/issues/table/groups"]);

    const first = issueGroupRowsOptions("ws-a", query, "status:done", 1, null);
    await qc.fetchQuery(first);
    // Reopening a loaded group uses the same page instead of appending it twice.
    await qc.fetchQuery(first);
    expect(requests).toHaveLength(2);
    await qc.fetchQuery(issueGroupRowsOptions("ws-a", query, "status:done", 1, "next-page"));
    expect(requests.slice(1).map((request) => request.body)).toEqual(
      [null, "next-page"].map((cursor) => ({
        query, group: { kind: "status" }, group_key: "status:done",
        hierarchy: { enabled: false }, parent_id: null, page: { limit: 30, cursor },
      })),
    );
    // Row pages do not replace authoritative totals.
    expect(qc.getQueryData(issueGroupsOptions("ws-a", query).queryKey)?.groups[1]?.count).toBe(200);
    qc.clear();
  });
});

it("puts scope, priority and status filters on both the count and row requests", async () => {
  const query = issueGroupQuery({ scope: "agents", priorities: ["urgent", "high"], statuses: ["done"] });
  expect(query).toMatchObject({
    scope: { kind: "workspace", assignee_types: ["agent", "squad"] },
    filters: { priorities: ["high", "urgent"], statuses: ["done"], include_sub_issues: true },
  });
  const bodies: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    bodies.push(JSON.parse(init.body as string));
    return Response.json(url.endsWith("/groups") ? counts : response());
  }));
  const qc = client();
  await qc.fetchQuery(issueGroupsOptions("ws-a", query));
  await qc.fetchQuery(issueGroupRowsOptions("ws-a", query, "status:done", 1, null));
  expect(bodies).toEqual([
    expect.objectContaining({ query }), expect.objectContaining({ query }),
  ]);
  const variants = [
    issueGroupQuery(),
    issueGroupQuery({ scope: "members" }),
    issueGroupQuery({ projectId: "other" }),
    issueGroupQuery({ priorities: ["low"] }),
  ];
  for (const other of variants) {
    expect(issueGroupsOptions("ws-a", other).queryKey).not.toEqual(issueGroupsOptions("ws-a", query).queryKey);
    expect(issueGroupRowsOptions("ws-a", other, "status:done", 1, null).queryKey)
      .not.toEqual(issueGroupRowsOptions("ws-a", query, "status:done", 1, null).queryKey);
  }
  expect(issueGroupsOptions("ws-b", query).queryKey).not.toEqual(issueGroupsOptions("ws-a", query).queryKey);
  qc.clear();
});

it("refreshes count snapshots without fetching hidden rows or other workspaces", async () => {
  const qc = client();
  const query = issueGroupQuery();
  const options = issueGroupsOptions("ws-a", query);
  const other = issueGroupsOptions("ws-b", query);
  qc.setQueryData(other.queryKey, { groups: counts.groups, total: 205, generation: 1 });
  const fetchMock = vi.fn(async () => Response.json(counts));
  vi.stubGlobal("fetch", fetchMock);
  const observer = new QueryObserver(qc, options);
  const unsubscribe = observer.subscribe(() => {});
  await vi.waitFor(() => expect(observer.getCurrentResult().isSuccess).toBe(true));
  const firstGeneration = observer.getCurrentResult().data!.generation;
  await refreshIssueGroups(qc, "ws-a");
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(observer.getCurrentResult().data!.generation).toBe(firstGeneration + 1);
  expect(qc.getQueryState(other.queryKey)?.isInvalidated).toBe(false);
  expect(issueGroupRowsOptions("ws-a", query, "status:done", firstGeneration, "old-tail").queryKey)
    .not.toEqual(issueGroupRowsOptions("ws-a", query, "status:done", firstGeneration + 1, null).queryKey);
  unsubscribe();
  qc.clear();
});

it("recycles only the replaced query's pages, preserving other filters, projects and workspaces", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(counts)));
  const qc = client();
  const query = issueGroupQuery({ projectId: "project-a" });
  qc.setQueryData(issueGroupsOptions("ws-a", query).queryKey, {
    groups: counts.groups, total: 205, generation: 1,
  });
  const previous = issueGroupRowsOptions("ws-a", query, "status:done", 1, null);
  const unaffected = [
    issueGroupRowsOptions("ws-a", issueGroupQuery({ projectId: "project-a", statuses: ["done"] }), "status:done", 1, null),
    issueGroupRowsOptions("ws-a", issueGroupQuery({ projectId: "project-b" }), "status:done", 1, null),
    issueGroupRowsOptions("ws-b", query, "status:done", 1, null),
  ];
  for (const entry of [previous, ...unaffected]) qc.setQueryData(entry.queryKey, response());
  const snapshot = await qc.fetchQuery(issueGroupsOptions("ws-a", query));
  expect(snapshot.generation).toBe(2);
  expect(qc.getQueryData(previous.queryKey)).toBeUndefined();
  for (const entry of unaffected) expect(qc.getQueryData(entry.queryKey)).toBeDefined();
  qc.clear();
});

it("keeps the existing pages when a count refresh fails", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ message: "Offline" }, { status: 503 })));
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const qc = client();
  const query = issueGroupQuery();
  const page = issueGroupRowsOptions("ws-a", query, "status:done", 1, null);
  qc.setQueryData(page.queryKey, response());
  await expect(qc.fetchQuery(issueGroupsOptions("ws-a", query))).rejects.toThrow();
  expect(qc.getQueryData(page.queryKey)).toBeDefined();
  error.mockRestore();
  qc.clear();
});

it("cancels a superseded in-flight tail and cannot republish it after the new snapshot", async () => {
  let completeTail!: (value: Response) => void;
  let tailSignal: AbortSignal | undefined;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/groups")) return Response.json(counts);
    tailSignal = init.signal ?? undefined;
    return new Promise<Response>((resolve) => { completeTail = resolve; });
  }));
  const qc = client();
  const query = issueGroupQuery();
  qc.setQueryData(issueGroupsOptions("ws-a", query).queryKey, {
    groups: counts.groups, total: 205, generation: 1,
  });
  const oldTail = issueGroupRowsOptions("ws-a", query, "status:done", 1, "tail");
  const pending = qc.fetchQuery(oldTail).catch((error: unknown) => error);
  await vi.waitFor(() => expect(tailSignal).toBeDefined());
  await qc.fetchQuery(issueGroupsOptions("ws-a", query));
  expect(tailSignal?.aborted).toBe(true);
  completeTail(Response.json(response()));
  await pending;
  expect(qc.getQueryData(oldTail.queryKey)).toBeUndefined();
  qc.clear();
});

it("pages metadata without hydrating issues when there are more than 100 statuses", async () => {
  const bodies: { page: { cursor: string | null } }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    bodies.push(body);
    return Response.json({ ...counts, next_cursor: body.page.cursor ? null : "more-statuses" });
  }));
  const qc = client();
  await qc.fetchQuery(issueGroupsOptions("ws-a", issueGroupQuery()));
  expect(bodies.map((body) => body.page.cursor)).toEqual([null, "more-statuses"]);
  qc.clear();
});

it.each(["groups", "rows"] as const)("rejects malformed %s instead of showing a false empty state", async (endpoint) => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ total: "broken" })));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const qc = client();
  const query = issueGroupQuery();
  await expect(endpoint === "groups"
    ? qc.fetchQuery(issueGroupsOptions("ws-a", query))
    : qc.fetchQuery(issueGroupRowsOptions("ws-a", query, "status:done", 1, null)))
    .rejects.toThrow();
  expect(warn).toHaveBeenCalled();
  warn.mockRestore();
  qc.clear();
});

it("forwards cancellation through the API to the pending row fetch", async () => {
  let requestSignal: AbortSignal | undefined;
  vi.stubGlobal("fetch", vi.fn((_url, init: RequestInit) => new Promise((_resolve, reject) => {
    requestSignal = init.signal ?? undefined;
    requestSignal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
  })));
  const controller = new AbortController();
  const pending = api.listIssueRows({
    query: issueGroupQuery(), group: { kind: "status" }, group_key: "status:done",
    hierarchy: { enabled: false }, parent_id: null, page: { limit: 30 },
  }, { signal: controller.signal });
  await vi.waitFor(() => expect(requestSignal).toBeDefined());
  controller.abort();
  await expect(pending).rejects.toThrow();
  expect(requestSignal?.aborted).toBe(true);
});

describe.each(["counts", "rows"] as const)("%s query isolation", (kind) => {
  const options = () => kind === "counts"
    ? issueGroupsOptions("ws-a", issueGroupQuery())
    : issueGroupRowsOptions("ws-a", issueGroupQuery(), "status:done", 1, null);
  const fetchQuery = (qc: QueryClient) => kind === "counts"
    ? qc.fetchQuery(issueGroupsOptions("ws-a", issueGroupQuery()))
    : qc.fetchQuery(issueGroupRowsOptions("ws-a", issueGroupQuery(), "status:done", 1, null));

  it.each(["workspace", "session", "cancel"])("does not publish a pending response after a %s change", async (change) => {
    let complete!: (value: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { complete = resolve; }));
    vi.stubGlobal("fetch", fetchMock);
    const qc = client();
    const pending = fetchQuery(qc).catch((error: unknown) => error);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    if (change === "workspace") {
      workspace.currentWorkspaceId = "ws-b";
      workspace.currentWorkspaceSlug = "other";
    } else if (change === "session") invalidateSessionEpoch();
    else await qc.cancelQueries({ queryKey: options().queryKey });
    complete(Response.json(kind === "counts" ? { ...counts, next_cursor: "more-statuses" } : response()));
    await pending;
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(qc.getQueryData(options().queryKey)).toBeUndefined();
    qc.clear();
  });

  it("captures the workspace header before asynchronous API initialization", async () => {
    let release!: () => void;
    initialize.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const fetchMock = vi.fn(async () => Response.json(kind === "counts" ? counts : response()));
    vi.stubGlobal("fetch", fetchMock);
    const qc = client();
    const pending = fetchQuery(qc).catch((error: unknown) => error);
    await vi.waitFor(() => expect(initialize).toHaveBeenCalledOnce());
    workspace.currentWorkspaceId = "ws-b";
    workspace.currentWorkspaceSlug = "other";
    release();
    await pending;
    expect(fetchMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      headers: expect.objectContaining({ "X-Workspace-Slug": "demo" }),
    }));
    expect(qc.getQueryData(options().queryKey)).toBeUndefined();
    qc.clear();
  });

  it("rejects a query for a workspace that is no longer current before dispatch", async () => {
    workspace.currentWorkspaceId = "ws-b";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const qc = client();
    await expect(fetchQuery(qc)).rejects.toThrow("Workspace changed");
    expect(fetchMock).not.toHaveBeenCalled();
    qc.clear();
  });
});

it("keeps only the current generation after 50 refreshes without losing collapse/reopen reuse", async () => {
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => Response.json(url.endsWith("/groups") ? counts : {
    ...response(), rows: Array.from({ length: 30 }, (_, index) => ({ issue: {
      id: `${JSON.parse(init.body as string).group_key}-${index}`,
      workspace_id: "ws-a", number: index, identifier: `DEMO-${index}`,
      title: "Task", description: null, status: "done", priority: "none",
      assignee_type: null, assignee_id: null, creator_type: "member", creator_id: "me",
      parent_issue_id: null, project_id: null, position: index, start_date: null, due_date: null,
      metadata: {}, properties: {}, created_at: "", updated_at: "",
    }, direct_child_count: 0 })),
  }));
  vi.stubGlobal("fetch", fetchMock);
  const qc = client();
  const query = issueGroupQuery();
  for (let refresh = 0; refresh < 50; refresh++) {
    const snapshot = await qc.fetchQuery(issueGroupsOptions("ws-a", query));
    for (const groupKey of ["status:todo", "status:in_review", "status:done"]) {
      const options = issueGroupRowsOptions("ws-a", query, groupKey, snapshot.generation, null);
      await qc.fetchQuery(options);
      const calls = fetchMock.mock.calls.length;
      await qc.fetchQuery(options);
      expect(fetchMock).toHaveBeenCalledTimes(calls);
    }
    const pages = qc.getQueriesData<{ rows: unknown[] }>({ queryKey: ["issues", "ws-a", "grouped", "rows"] });
    expect(pages).toHaveLength(3);
    expect(pages.reduce((total, [, page]) => total + (page?.rows.length ?? 0), 0)).toBe(90);
  }
  qc.clear();
});
