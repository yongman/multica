// @vitest-environment node
import { QueryClient } from "@tanstack/react-query";
import type { Issue, IssueTableQuerySpec, IssueTableRowsResponse } from "@multica/core/types";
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
