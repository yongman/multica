import { queryOptions } from "@tanstack/react-query";
import type {
  IssuePriority,
  IssueStatus,
  IssueTableGroupDescriptor,
  IssueTableQuerySpec,
} from "@multica/core/types";
import { api } from "@/data/api";
import { i18n } from "@/lib/i18n/singleton";
import { issueKeys } from "./issue-keys";

export const ISSUE_GROUP_PAGE_SIZE = 30;

/** Counts and rows must use the same server filters, including sub-issues. */
export function issueGroupQuery({
  projectId,
  scope = "all",
  statuses = [],
  priorities = [],
}: {
  projectId?: string;
  scope?: "all" | "members" | "agents";
  statuses?: IssueStatus[];
  priorities?: IssuePriority[];
} = {}): IssueTableQuerySpec {
  const assignee_types = scope === "members"
    ? ["member" as const]
    : scope === "agents" ? ["agent" as const, "squad" as const] : undefined;
  return {
    scope: projectId
      ? { kind: "project", project_id: projectId, assignee_types }
      : { kind: "workspace", assignee_types },
    filters: {
      statuses: [...statuses].sort(),
      priorities: [...priorities].sort(),
      include_sub_issues: true,
    },
    sort: { field: "position", direction: "asc" },
  };
}

export const issueGroupsOptions = (wsId: string | null, query: IssueTableQuerySpec) =>
  queryOptions({
    queryKey: [...issueKeys.grouped(wsId), "counts", query] as const,
    queryFn: async ({ signal }) => {
      const groups: IssueTableGroupDescriptor[] = [];
      let cursor: string | null = null;
      const seen = new Set<string>();
      let total = 0;
      do {
        const page = await api.listIssueGroups({
          query, group: { kind: "status" }, page: { limit: 100, cursor },
        }, { signal });
        if (!page.query_fingerprint || (page.next_cursor && seen.has(page.next_cursor))) {
          throw new Error(i18n.t("issues:errors.incomplete_list"));
        }
        groups.push(...page.groups);
        total = page.total;
        cursor = page.next_cursor;
        if (cursor) seen.add(cursor);
      } while (cursor);
      return { groups, total };
    },
    enabled: !!wsId,
  });

export const issueGroupRowsOptions = (
  wsId: string | null,
  query: IssueTableQuerySpec,
  groupKey: string,
  generation: number,
  cursor: string | null,
) => queryOptions({
  queryKey: [...issueKeys.grouped(wsId), "rows", query, generation, groupKey, cursor] as const,
  queryFn: async ({ signal }) => {
    const page = await api.listIssueRows({
      query,
      group: { kind: "status" },
      group_key: groupKey,
      hierarchy: { enabled: false },
      parent_id: null,
      page: { limit: ISSUE_GROUP_PAGE_SIZE, cursor },
    }, { signal });
    if (!page.query_fingerprint || (page.next_cursor && page.next_cursor === cursor)) {
      throw new Error(i18n.t("issues:errors.incomplete_list"));
    }
    return page;
  },
  enabled: !!wsId,
  // Counts own refreshes. A new counts snapshot starts again at the head,
  // rather than reusing tail cursors from an older result set.
  staleTime: Infinity,
  retry: false,
});

