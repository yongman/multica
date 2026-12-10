import { useState } from "react";
import { hashKey, useQueries, useQuery } from "@tanstack/react-query";
import type { Issue, IssueStatusEntry, IssueTableQuerySpec } from "@multica/core/types";
import { issueGroupsOptions, issueGroupRowsOptions } from "@/data/queries/issue-groups";
import { sortIssueSections } from "./group-issues-by-status";

const expandedByDefault = (status: string) => status !== "done" && status !== "cancelled";

export function usePagedIssueSections(
  wsId: string | null,
  query: IssueTableQuerySpec,
  statuses: IssueStatusEntry[],
) {
  const counts = useQuery(issueGroupsOptions(wsId, query));
  const scope = hashKey([wsId, query]);
  const [folds, setFolds] = useState<Record<string, Record<string, boolean>>>({});
  const expanded = (status: string) => folds[scope]?.[status] ?? expandedByDefault(status);

  // A refreshed count snapshot can reflect moved/deleted rows. Discard its
  // previous cursor chain so those rows cannot survive in an old tail page.
  const generation = counts.data?.generation ?? 0;
  const identity = `${scope}:${generation}`;
  const [paging, setPaging] = useState<{
    identity: string;
    cursors: Record<string, (string | null)[]>;
  }>({ identity, cursors: {} });
  const cursors = paging.identity === identity ? paging.cursors : {};
  const groups = counts.data?.groups ?? [];
  const targets = groups.flatMap((group) =>
    group.value.kind === "status" && expanded(group.value.status)
      ? (cursors[group.key] ?? [null]).map((cursor) => ({ groupKey: group.key, cursor }))
      : [],
  );
  const pages = useQueries({
    queries: targets.map(({ groupKey, cursor }) =>
      issueGroupRowsOptions(wsId, query, groupKey, generation, cursor)),
  });
  const sections = sortIssueSections(groups.flatMap((group) => {
    if (group.value.kind !== "status") return [];
    const status = group.value.status;
    const indexes = targets.flatMap((target, index) => target.groupKey === group.key ? [index] : []);
    const results = indexes.map((index) => pages[index]!);
    const unique = new Map<string, Issue>();
    for (const result of results) {
      for (const row of result.data?.rows ?? []) {
        // Realtime may move a row before refreshed counts replace this page.
        if (row.issue.status === status) unique.set(row.issue.id, row.issue);
      }
    }
    const tail = results.at(-1);
    const nextCursor = tail?.data?.next_cursor;
    const isFetching = results.some((result) => result.isFetching);
    const error = results.find((result) => result.error)?.error;
    return [{
      status,
      count: group.count,
      expanded: expanded(status),
      data: [...unique.values()],
      isFetching,
      error,
      hasMore: !!nextCursor,
      loadMore: () => {
        if (!nextCursor || isFetching || error) return;
        setPaging((current) => {
          const previous = current.identity === identity ? current.cursors : {};
          const chain = previous[group.key] ?? [null];
          if (chain.includes(nextCursor)) return current;
          return { identity, cursors: { ...previous, [group.key]: [...chain, nextCursor] } };
        });
      },
      retry: () => {
        for (const result of results) if (result.error) void result.refetch();
      },
    }];
  }), statuses, "workflow");

  return {
    sections,
    total: counts.data?.total ?? 0,
    isLoading: counts.isLoading,
    error: counts.error,
    isRefetching: counts.isRefetching,
    refetch: counts.refetch,
    toggleSection: (status: string) => setFolds((current) => ({
      ...current,
      [scope]: { ...current[scope], [status]: !(current[scope]?.[status] ?? expandedByDefault(status)) },
    })),
  };
}
