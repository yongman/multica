// @vitest-environment node
import { QueryClient } from "@tanstack/react-query";
import type { Issue } from "@multica/core/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { issueGroupQuery, issueGroupsOptions, issueGroupRowsOptions } from "@/data/queries/issue-groups";
import { issueKeys } from "@/data/queries/issue-keys";
import {
  refreshIssueGroups,
  updateIssueGroups,
  createIssueInGroups,
  deleteIssueFromGroups,
  patchGroupedIssue,
} from "./issue-group-refresh";

vi.mock("@/data/api", () => ({ api: {} }));

const qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
const wsId = "ws-a";
const task = (id: string, projectId: string): Issue => ({
  id, project_id: projectId, status: "done", priority: "none", position: 1,
  assignee_type: "member", assignee_id: "person", title: "Original", revision: 1,
} as Issue);

function seed(projectId?: string, issue = task("a", projectId ?? "project-a")) {
  const query = issueGroupQuery({ projectId });
  const counts = issueGroupsOptions(wsId, query);
  qc.setQueryData(counts.queryKey, { groups: [], total: 60, generation: 1 });
  const rows = [null, "tail"].map((cursor) => issueGroupRowsOptions(wsId, query, "status:done", 1, cursor));
  for (const row of rows) qc.setQueryData(row.queryKey, {
    query_fingerprint: "snapshot", group_key: "status:done", parent_id: null,
    total: 60, branch_total: 60, rows: [{ issue, direct_child_count: 0 }], next_cursor: "next",
  });
  return { counts, rows };
}
afterEach(() => qc.clear());

describe("grouped issue event routing", () => {
  it("keeps project A's second page while a project B title is edited, and patches B in place", async () => {
    const a = seed("project-a");
    const b = seed("project-b", task("b", "project-b"));
    const updated = { ...task("b", "project-b"), title: "Renamed", revision: 2 };
    const beforeA = qc.getQueryData(a.rows[1]!.queryKey);
    await updateIssueGroups(qc, wsId, updated);
    expect(qc.getQueryData(a.rows[1]!.queryKey)).toBe(beforeA);
    for (const list of [a, b]) {
      expect(qc.getQueryState(list.counts.queryKey)?.isInvalidated).toBe(false);
      expect(qc.getQueryData(list.rows[1]!.queryKey)).toBeDefined();
    }
    expect(qc.getQueryData(b.rows[1]!.queryKey)?.rows[0]?.issue.title).toBe("Renamed");
  });

  it("does not refresh project A for an unloaded project B update", async () => {
    const a = seed("project-a");
    const b = seed("project-b");
    const workspace = seed();
    await updateIssueGroups(qc, wsId, task("unloaded", "project-b"));
    expect(qc.getQueryState(a.counts.queryKey)?.isInvalidated).toBe(false);
    expect(qc.getQueryState(b.counts.queryKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(workspace.counts.queryKey)?.isInvalidated).toBe(true);
  });

  it("refreshes affected memberships on a status change, keeping other projects in place", async () => {
    const a = seed("project-a");
    const b = seed("project-b", task("b", "project-b"));
    await updateIssueGroups(qc, wsId, { ...task("a", "project-a"), status: "todo", revision: 2 });
    expect(qc.getQueryState(a.counts.queryKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(b.counts.queryKey)?.isInvalidated).toBe(false);
  });

  it("honors membership-change flags after another observer has patched the cached issue", async () => {
    const a = seed("project-a");
    const todo = issueGroupsOptions(wsId, issueGroupQuery({ projectId: "project-a", statuses: ["todo"] }));
    qc.setQueryData(todo.queryKey, { total: 1, generation: 1, groups: [] });
    const completed = task("off-screen", "project-a");
    qc.setQueryData(issueKeys.detail(wsId, completed.id), completed);
    await updateIssueGroups(qc, wsId, completed, { membershipChanged: true });
    expect(qc.getQueryState(a.counts.queryKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(todo.queryKey)?.isInvalidated).toBe(true);
  });

  it("refreshes both ends of a project move", async () => {
    const a = seed("project-a");
    const b = seed("project-b", task("b", "project-b"));
    const c = seed("project-c", task("c", "project-c"));
    await updateIssueGroups(qc, wsId, { ...task("a", "project-b"), revision: 2 }, { projectChanged: true });
    expect(qc.getQueryState(a.counts.queryKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(b.counts.queryKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(c.counts.queryKey)?.isInvalidated).toBe(false);
  });

  it("routes creation and deletion to their projects", async () => {
    const a = seed("project-a");
    const b = seed("project-b", task("b", "project-b"));
    await createIssueInGroups(qc, wsId, task("new", "project-b"));
    expect(qc.getQueryState(a.counts.queryKey)?.isInvalidated).toBe(false);
    expect(qc.getQueryState(b.counts.queryKey)?.isInvalidated).toBe(true);
    await deleteIssueFromGroups(qc, wsId, "a");
    expect(qc.getQueryState(a.counts.queryKey)?.isInvalidated).toBe(true);
  });

  it("refreshes all project counts when a removed issue's project is unknown", async () => {
    const a = seed("project-a");
    const b = seed("project-b");
    await deleteIssueFromGroups(qc, wsId, "unloaded");
    for (const list of [a, b]) expect(qc.getQueryState(list.counts.queryKey)?.isInvalidated).toBe(true);
  });

  it("patches labels without restarting pagination and ignores older row revisions", () => {
    const a = seed("project-a");
    patchGroupedIssue(qc, wsId, { id: "a", labels: [], revision: 2 });
    patchGroupedIssue(qc, wsId, { id: "a", title: "Stale", revision: 1 });
    expect(qc.getQueryData(a.rows[1]!.queryKey)?.rows[0]?.issue).toMatchObject({
      title: "Original", labels: [], revision: 2,
    });
    expect(qc.getQueryState(a.counts.queryKey)?.isInvalidated).toBe(false);
  });

  it("keeps reconnect as an authoritative refresh of all lists in the workspace", async () => {
    const a = seed("project-a");
    const b = seed("project-b");
    await refreshIssueGroups(qc, wsId);
    for (const list of [a, b]) expect(qc.getQueryState(list.counts.queryKey)?.isInvalidated).toBe(true);
  });
});
