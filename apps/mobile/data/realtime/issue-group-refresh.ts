import type { QueryClient } from "@tanstack/react-query";
import { issueKeys } from "@/data/queries/issue-keys";
import { refreshQuery } from "./query-refresh";

/** Refresh metadata first; its new snapshot restarts only expanded branches. */
export function refreshIssueGroups(qc: QueryClient, wsId: string | null) {
  return Promise.all(qc.getQueryCache().findAll({
    queryKey: issueKeys.grouped(wsId),
    predicate: (query) => query.queryKey[3] === "counts",
  }).map((query) => refreshQuery(qc, query.queryKey)));
}
