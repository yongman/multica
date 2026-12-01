import { hashKey, type QueryClient } from "@tanstack/react-query";
import type { Issue, IssueTableQuerySpec, IssueTableRowsResponse } from "@multica/core/types";
import { issueKeys } from "@/data/queries/issue-keys";
import { refreshQuery } from "./query-refresh";

/** Refresh metadata first; its new snapshot restarts only expanded branches. */
export function refreshIssueGroups(
  qc: QueryClient,
  wsId: string | null,
  affected: (query: IssueTableQuerySpec) => boolean = () => true,
) {
  return Promise.all(qc.getQueryCache().findAll({
    queryKey: issueKeys.grouped(wsId),
    predicate: (query) => query.queryKey[3] === "counts" &&
      affected(query.queryKey[4] as IssueTableQuerySpec),
  }).map((query) => refreshQuery(qc, query.queryKey)));
}

/** Retain current fold/reopen pages, but never retain superseded snapshots. */
export function discardSupersededIssuePages(
  qc: QueryClient,
  wsId: string | null,
  query: IssueTableQuerySpec,
  generation: number,
) {
  const identity = hashKey([query]);
  qc.removeQueries({
    queryKey: [...issueKeys.grouped(wsId), "rows"],
    predicate: (entry) => hashKey([entry.queryKey[4]]) === identity &&
      entry.queryKey[5] !== generation,
  });
}

function rowPages(qc: QueryClient, wsId: string | null) {
  return qc.getQueriesData<IssueTableRowsResponse>({
    queryKey: [...issueKeys.grouped(wsId), "rows"],
  });
}

function cachedIssue(qc: QueryClient, wsId: string | null, id: string) {
  for (const [, page] of rowPages(qc, wsId)) {
    const issue = page?.rows.find((row) => row.issue.id === id)?.issue;
    if (issue) return issue;
  }
  return qc.getQueryData<Issue>(issueKeys.detail(wsId, id)) ??
    qc.getQueriesData<Issue[]>({ queryKey: issueKeys.list(wsId) })
      .flatMap(([, issues]) => issues ?? []).find((issue) => issue.id === id);
}

export function patchGroupedIssue(
  qc: QueryClient,
  wsId: string | null,
  partial: Partial<Issue> & { id: string },
) {
  for (const [key, page] of rowPages(qc, wsId)) {
    if (!page?.rows.some((row) => row.issue.id === partial.id)) continue;
    qc.setQueryData<IssueTableRowsResponse>(key, {
      ...page,
      rows: page.rows.map((row) => row.issue.id === partial.id &&
          (row.issue.revision === undefined ||
            (partial.revision !== undefined && partial.revision >= row.issue.revision))
        ? { ...row, issue: { ...row.issue, ...partial } }
        : row),
    });
  }
}

function scopeContains(query: IssueTableQuerySpec, issue: Issue) {
  return query.scope.kind === "workspace" ||
    (query.scope.kind === "project" && query.scope.project_id === issue.project_id);
}

function listMayContain(query: IssueTableQuerySpec, issue: Issue) {
  if (!scopeContains(query, issue)) return false;
  const types = query.scope.kind === "workspace" || query.scope.kind === "project"
    ? query.scope.assignee_types : undefined;
  return (!types?.length || (issue.assignee_type !== null && types.includes(issue.assignee_type))) &&
    (!query.filters.statuses?.length || query.filters.statuses.includes(issue.status)) &&
    (!query.filters.priorities?.length || query.filters.priorities.includes(issue.priority));
}

/** Title/description changes patch loaded pages; membership/order changes refetch. */
export function updateIssueGroups(
  qc: QueryClient,
  wsId: string | null,
  issue: Issue,
  options: { projectChanged?: boolean; membershipChanged?: boolean; previous?: Issue } = {},
) {
  const previous = options.previous ?? cachedIssue(qc, wsId, issue.id);
  if (previous?.revision !== undefined && issue.revision !== undefined &&
      issue.revision < previous.revision) return Promise.resolve([]);
  patchGroupedIssue(qc, wsId, issue);
  const membershipFields = ["status", "priority", "assignee_type", "assignee_id", "project_id", "position"] as const;
  if (previous && (issue.revision !== undefined || previous.revision === undefined) &&
      !options.projectChanged && !options.membershipChanged &&
      membershipFields.every((field) => previous[field] === issue[field])) {
    return Promise.resolve([]);
  }
  // Move/delete events can omit the old project. Only that uncertainty calls
  // for refreshing other project counts; an ordinary edit never does.
  const unknownOldProject = options.projectChanged &&
    (!previous || previous.project_id === issue.project_id);
  const unknownOldMembership = options.membershipChanged &&
    (!previous || membershipFields.every((field) => previous[field] === issue[field]));
  return refreshIssueGroups(qc, wsId, (query) => unknownOldProject ||
    (previous && !unknownOldMembership
      ? listMayContain(query, previous) || listMayContain(query, issue)
      : scopeContains(query, issue)));
}

export function createIssueInGroups(qc: QueryClient, wsId: string | null, issue: Issue) {
  return refreshIssueGroups(qc, wsId, (query) => listMayContain(query, issue));
}

export function deleteIssueFromGroups(qc: QueryClient, wsId: string | null, issueId: string) {
  const previous = cachedIssue(qc, wsId, issueId);
  return refreshIssueGroups(qc, wsId, (query) => !previous || listMayContain(query, previous));
}
