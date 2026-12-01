// @vitest-environment node
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { IssueTableGroupsResponse } from "@multica/core/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "@/data/api";
import { issueGroupQuery, issueGroupsOptions, issueGroupRowsOptions } from "./issue-groups";
import { refreshIssueGroups } from "@/data/realtime/issue-group-refresh";

vi.hoisted(() => { process.env.EXPO_PUBLIC_API_URL = "https://api.example.test"; });
vi.mock("@/data/workspace-store", () => ({ getCurrentSlug: () => "demo" }));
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
      groups: counts.groups, total: 205,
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
  qc.setQueryData(other.queryKey, { groups: counts.groups, total: 205 });
  const fetchMock = vi.fn(async () => Response.json(counts));
  vi.stubGlobal("fetch", fetchMock);
  const observer = new QueryObserver(qc, options);
  const unsubscribe = observer.subscribe(() => {});
  await vi.waitFor(() => expect(observer.getCurrentResult().isSuccess).toBe(true));
  const firstGeneration = observer.getCurrentResult().dataUpdatedAt;
  await refreshIssueGroups(qc, "ws-a");
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(observer.getCurrentResult().dataUpdatedAt).toBeGreaterThanOrEqual(firstGeneration);
  expect(qc.getQueryState(other.queryKey)?.isInvalidated).toBe(false);
  expect(issueGroupRowsOptions("ws-a", query, "status:done", firstGeneration, "old-tail").queryKey)
    .not.toEqual(issueGroupRowsOptions("ws-a", query, "status:done", firstGeneration + 1, null).queryKey);
  unsubscribe();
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
