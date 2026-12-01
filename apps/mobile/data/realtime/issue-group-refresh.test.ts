// @vitest-environment node
import { QueryClient } from "@tanstack/react-query";
import type { Issue, Label } from "@multica/core/types";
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
import { patchIssueDetail, patchIssueLabels } from "./issue-ws-updaters";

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
  const rows = [null, "tail"].map((cursor) => issueGroupRowsOptions(wsId, query, `status:${issue.status}`, 1, cursor));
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

  it("patches full snapshots without restarting pagination and ignores older row revisions", () => {
    const a = seed("project-a");
    patchGroupedIssue(qc, wsId, { id: "a", title: "Latest", revision: 2 });
    patchGroupedIssue(qc, wsId, { id: "a", title: "Stale", revision: 1 });
    expect(qc.getQueryData(a.rows[1]!.queryKey)?.rows[0]?.issue).toMatchObject({
      title: "Latest", revision: 2,
    });
    expect(qc.getQueryState(a.counts.queryKey)?.isInvalidated).toBe(false);
  });

  it.each([undefined, "project-a"])(
    "applies an earlier status move after later labels without losing either projection (project: %s)",
    async (projectId) => {
      const original = { ...task("a", "project-a"), status: "todo", labels: [] } as Issue;
      const list = seed(projectId, original);
      const labels = [{ id: "latest-label", name: "Latest" }] as Label[];
      qc.setQueryData(issueKeys.detail(wsId, original.id), original);
      patchIssueLabels(qc, wsId, original.id, labels, 3);
      for (const page of list.rows) {
        expect(qc.getQueryData(page.queryKey)?.rows[0]?.issue).toMatchObject({
          status: "todo", revision: 1, labels,
        });
      }
      expect(qc.getQueryState(list.counts.queryKey)?.isInvalidated).toBe(false);

      await updateIssueGroups(qc, wsId, { ...original, status: "done", revision: 2 }, {
        membershipChanged: true,
      });
      expect(qc.getQueryState(list.counts.queryKey)?.isInvalidated).toBe(true);
      patchIssueDetail(qc, wsId, { ...original, status: "done", revision: 3, labels });
      patchIssueLabels(qc, wsId, original.id, [], 2);
      patchGroupedIssue(qc, wsId, { ...original, title: "Stale", revision: 1 });
      for (const page of list.rows) {
        expect(qc.getQueryData(page.queryKey)?.rows[0]?.issue).toMatchObject({
          status: "done", title: "Original", revision: 2, labels,
        });
      }

      patchGroupedIssue(qc, wsId, { ...original, status: "done", labels: [], revision: 4 });
      patchIssueLabels(qc, wsId, original.id, labels, 3);
      for (const page of list.rows) {
        expect(qc.getQueryData(page.queryKey)?.rows[0]?.issue).toMatchObject({
          status: "done", revision: 4, labels: [],
        });
      }
    },
  );

  it("keeps reconnect as an authoritative refresh of all lists in the workspace", async () => {
    const a = seed("project-a");
    const b = seed("project-b");
    await refreshIssueGroups(qc, wsId);
    for (const list of [a, b]) expect(qc.getQueryState(list.counts.queryKey)?.isInvalidated).toBe(true);
  });
});
