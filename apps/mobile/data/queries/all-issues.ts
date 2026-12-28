import type { Issue, ListIssuesParams } from "@multica/core/types";
import type { QueryClient } from "@tanstack/react-query";
import { api } from "@/data/api";
import { refreshStaleIssueDetail } from "@/data/realtime/issue-ws-updaters";
import { assertCurrentSession, currentSessionEpoch } from "@/data/session-epoch";
import { i18n } from "@/lib/i18n/singleton";
import { issueKeys } from "./issue-keys";

async function captureIssueScope(wsId: string | null, signal?: AbortSignal) {
  const epoch = currentSessionEpoch();
  // Key-only query consumers must not load native persistence.
  const { useWorkspaceStore } = await import("@/data/workspace-store");
  return () => {
    assertCurrentSession(epoch);
    if (!wsId || useWorkspaceStore.getState().currentWorkspaceId !== wsId) {
      throw new Error("Workspace changed");
    }
    if (signal?.aborted) throw new Error("Request aborted");
  };
}

type IssuePage = { issues: Pick<Issue, "id" | "workspace_id" | "revision">[] };

/** Children and search results can reveal a missed update even after a PUT settles. */
export async function fetchIssuePage<T extends IssuePage>(
  client: QueryClient,
  wsId: string | null,
  signal: AbortSignal,
  load: () => Promise<T>,
): Promise<T> {
  const assertScope = await captureIssueScope(wsId, signal);
  assertScope();
  const page = await load();
  assertScope();
  for (const issue of page.issues) refreshStaleIssueDetail(client, wsId, issue);
  return page;
}

/** Keep the flat Issue[] cache used by mutations and realtime, but drain the
 * server's 100-row pages before publishing a complete result. */
export async function fetchAllIssues(
  client: QueryClient,
  wsId: string | null,
  filter: Omit<ListIssuesParams, "limit" | "offset" | "sort_by" | "sort_direction">,
  signal?: AbortSignal,
): Promise<Issue[]> {
  const assertScope = await captureIssueScope(wsId, signal);
  const incomplete = () => new Error(i18n.t("issues:errors.incomplete_list"));
  const issues = new Map<string, Issue>();
  let offset = 0;
  let total = 0;
  do {
    assertScope();
    // An immutable ordering avoids edits moving rows across page boundaries.
    const page = await api.listIssues(
      { ...filter, limit: 100, offset, sort_by: "created_at", sort_direction: "asc" },
      { signal },
    );
    assertScope();
    if (page.issues.length === 0 && offset < total) throw incomplete();
    if (page.total < offset + page.issues.length) throw incomplete();
    const previousSize = issues.size;
    for (const issue of page.issues) issues.set(issue.id, issue);
    if (page.issues.length > 0 && issues.size === previousSize) throw incomplete();
    offset += page.issues.length;
    total = page.total;
  } while (offset < total);
  if (issues.size < total) throw incomplete();
  // Pulls and reconnects can discover revisions missed by the socket.
  // Walk only cached details and reuse the completed list's id index.
  for (const [, detail] of client.getQueriesData<Issue>({ queryKey: issueKeys.details(wsId) })) {
    const row = detail && issues.get(detail.id);
    if (row) refreshStaleIssueDetail(client, wsId, row);
  }
  // Preserve the list's existing manual order after traversing stable pages.
  return [...issues.values()].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
}
