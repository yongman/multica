// @vitest-environment node
import { QueryClient } from "@tanstack/react-query";
import type { Issue, IssueTableQuerySpec, IssueTableRowsResponse, IssueUpdatedPayload } from "@multica/core/types";
import { afterEach, expect, it, vi } from "vitest";
import { issueKeys } from "@/data/queries/issue-keys";
import { useIssuesRealtime } from "./use-issues-realtime";

type Subscription = (ws: {
  on: (event: string, callback: (payload: unknown) => void) => () => void;
  onReconnect: (callback: () => void) => () => void;
}, wsId: string) => (() => void)[];
const state = vi.hoisted(() => ({
  qc: undefined as unknown as QueryClient,
  setup: undefined as unknown as Subscription,
}));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tanstack/react-query")>(),
  useQueryClient: () => state.qc,
}));
vi.mock("@/lib/use-ws-subscriptions", () => ({
  useWSSubscriptions: (setup: Subscription) => { state.setup = setup; },
}));
afterEach(() => state.qc.clear());

it("routes title edits through the subscription without resetting either loaded project's pages", async () => {
  state.qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  const keys = (id: string) => {
    const query: IssueTableQuerySpec = {
      scope: { kind: "project", project_id: id }, filters: {}, sort: { field: "position", direction: "asc" },
    };
    return {
      counts: [...issueKeys.grouped("ws-a"), "counts", query],
      tail: [...issueKeys.grouped("ws-a"), "rows", query, 1, "status:done", "tail"],
    };
  };
  const a = keys("project-a");
  const b = keys("project-b");
  const task = (id: string) => ({
    id, title: "Original", project_id: `project-${id}`, position: 1,
    status: "done", priority: "none", assignee_type: null, assignee_id: null, revision: 1,
  } as Issue);
  for (const [keys, id] of [[a, "a"], [b, "b"]] as const) {
    state.qc.setQueryData(keys.counts, { generation: 1, total: 60, groups: [] });
    state.qc.setQueryData<IssueTableRowsResponse>(keys.tail, {
      query_fingerprint: "snapshot", group_key: "status:done", parent_id: null,
      total: 60, branch_total: 60, rows: [{ issue: task(id), direct_child_count: 0 }], next_cursor: null,
    });
  }
  const events = new Map<string, (payload: unknown) => void>();
  let reconnect!: () => void;
  useIssuesRealtime();
  state.setup({
    on: (event, callback) => { events.set(event, callback); return () => {}; },
    onReconnect: (callback) => { reconnect = callback; return () => {}; },
  }, "ws-a");
  events.get("issue:updated")!({ issue: { ...task("b"), title: "Renamed", revision: 2 }, title_changed: true });
  await Promise.resolve();
  for (const keys of [a, b]) {
    expect(state.qc.getQueryState(keys.counts)?.isInvalidated).toBe(false);
    expect(state.qc.getQueryData(keys.tail)).toBeDefined();
  }
  expect(state.qc.getQueryData<IssueTableRowsResponse>(b.tail)?.rows[0]?.issue.title).toBe("Renamed");
  reconnect();
  await vi.waitFor(() => {
    for (const keys of [a, b]) expect(state.qc.getQueryState(keys.counts)?.isInvalidated).toBe(true);
  });
});

it.each(["workspace", "project"] as const)(
  "refreshes both priority filters for collapsed Done after the detail observer updates first (%s)",
  async (scope) => {
    state.qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const countsKey = (priority: "low" | "high", wsId = "ws-a", projectId = "project-a") => {
      const query: IssueTableQuerySpec = {
        scope: scope === "workspace" ? { kind: "workspace" } : { kind: "project", project_id: projectId },
        filters: { priorities: [priority] },
        sort: { field: "position", direction: "asc" },
      };
      return [...issueKeys.grouped(wsId), "counts", query];
    };
    const low = countsKey("low");
    const high = countsKey("high");
    const other = countsKey("low", scope === "workspace" ? "ws-b" : "ws-a", "project-b");
    for (const key of [low, high, other]) {
      state.qc.setQueryData(key, { generation: 1, total: 1, groups: [] });
    }
    const updated = {
      id: "task", project_id: "project-a", status: "done", priority: "high", revision: 2,
    } as Issue;
    state.qc.setQueryData(issueKeys.detail("ws-a", updated.id), updated);
    const events = new Map<string, (payload: unknown) => void>();
    useIssuesRealtime();
    state.setup({
      on: (event, callback) => { events.set(event, callback); return () => {}; },
      onReconnect: () => () => {},
    }, "ws-a");
    const payload: IssueUpdatedPayload = { issue: updated, priority_changed: true };
    events.get("issue:updated")!(payload);
    await vi.waitFor(() => {
      expect(state.qc.getQueryState(low)?.isInvalidated).toBe(true);
      expect(state.qc.getQueryState(high)?.isInvalidated).toBe(true);
    });
    expect(state.qc.getQueryState(other)?.isInvalidated).toBe(false);
    expect(state.qc.getQueryCache().findAll({
      queryKey: [...issueKeys.grouped("ws-a"), "rows"],
    })).toHaveLength(0);
  },
);
