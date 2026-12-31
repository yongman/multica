/**
 * Issue queries — workspace-wide list, single-issue detail, timeline.
 * Mobile-owned; mirrors a strict subset of packages/core/issues/queries.ts.
 *
 * Query keys live in ./issue-keys so detail / timeline / list / myList all
 * sit under the `issues/<wsId>` prefix — WS handlers can invalidate the
 * whole subtree with one call when needed.
 */
import type { Issue } from "@multica/core/types";
import { queryOptions, replaceEqualDeep, type QueryClient } from "@tanstack/react-query";
import { api } from "@/data/api";
import { hasPendingLabels } from "@/data/issue-edit";
import { recordIssueDetailRead } from "@/data/realtime/issue-ws-updaters";
import { captureQuestionRead } from "@/data/stores/question-drafts-store";
import { issueKeys } from "./issue-keys";
import { fetchAllIssues, fetchIssuePage } from "./all-issues";

export { issueKeys } from "./issue-keys";

/**
 * Workspace-wide issue list. Backend filters by `X-Workspace-Slug` header
 * (root CLAUDE.md "All queries filter by workspace_id"), so we pass an
 * empty filter — every permitted page is loaded for the current workspace.
 *
 * Cache shape: flat `Issue[]` (we strip `.issues` from the response) so
 * the WS updaters can patch this list with the same shape as
 * myIssueListOptions. Partial pages are never published as a complete list.
 */
export const issueListOptions = (wsId: string | null) =>
  queryOptions({
    queryKey: issueKeys.list(wsId),
    queryFn: ({ client, signal }) => fetchAllIssues(client, wsId, {}, signal),
    enabled: !!wsId,
  });

export function searchIssues(
  client: QueryClient,
  wsId: string | null,
  params: Parameters<typeof api.searchIssues>[0],
  signal: AbortSignal,
) {
  return fetchIssuePage(client, wsId, signal, () => api.searchIssues(params, { signal }));
}

export const issueDetailOptions = (wsId: string | null, id: string) =>
  queryOptions({
    queryKey: issueKeys.detail(wsId, id),
    queryFn: async ({ client, queryKey, signal }) => {
      const issue = await api.getIssue(id, { signal });
      if (!signal.aborted) recordIssueDetailRead(client, queryKey, issue);
      return issue;
    },
    // Compare at cache commit time. A realtime update can overtake a pull,
    // and a GET at the same revision can still supply detail-only fields.
    structuralSharing: (previous, incoming) => {
      const current = previous as Issue | undefined;
      const next = incoming as Issue;
      if (current?.revision !== undefined && next.revision !== undefined &&
          current.workspace_id === next.workspace_id && current.id === next.id &&
          next.revision < current.revision) {
        return current;
      }
      const shared = replaceEqualDeep(previous, next);
      // An identical server snapshot still confirms optimistic membership.
      if (current?.labels !== next.labels && hasPendingLabels(current?.labels)) {
        return { ...shared, labels: next.labels };
      }
      return shared;
    },
    enabled: !!wsId && !!id,
  });

/** The dedicated children endpoint returns every visible direct child. */
export const childIssuesOptions = (wsId: string | null, id: string) =>
  queryOptions({
    queryKey: issueKeys.children(wsId, id),
    queryFn: async ({ client, signal }) => {
      const page = await fetchIssuePage(client, wsId, signal, () => api.listChildIssues(id, { signal }));
      return page.issues;
    },
    enabled: !!wsId && !!id,
    refetchOnMount: "always",
  });

/**
 * Single query over the full issue timeline (ASC, oldest first). Mirrors
 * web's `issueTimelineOptions` post-#2322 — server returns the whole list
 * in one shot, client-side pagination was deleted.
 */
export const issueTimelineOptions = (wsId: string | null, id: string) =>
  queryOptions({
    queryKey: issueKeys.timeline(wsId, id),
    queryFn: async ({ client, queryKey, signal }) => {
      const accept = wsId && captureQuestionRead(wsId, id, signal);
      const entries = await api.listTimeline(id, { signal });
      if (!accept || signal.aborted || !entries.some(entry => entry.question)) return entries;

      // Wait for Query to commit this fetch. A cancelled GET can still
      // return data, and setQueryData also emits success for local patches.
      const cache = client.getQueryCache();
      const query = cache.find({ queryKey, exact: true });
      if (!query) return entries;
      const unsubscribe = cache.subscribe(event => {
        if (event.query !== query) return;
        if (event.type === "removed") return unsubscribe();
        if (event.type !== "updated") return;
        const { action } = event;
        if (action.type === "error" || action.type === "fetch") return unsubscribe();
        if (action.type !== "success" || action.manual) return;
        unsubscribe();
        accept(entries);
      });
      signal.addEventListener("abort", unsubscribe, { once: true });
      return entries;
    },
    // A question may have closed or reopened while this issue was unmounted.
    staleTime: 0,
    enabled: !!wsId && !!id,
  });

/**
 * Currently-active tasks for an issue. Lifecycle events refresh metadata;
 * task:message patches only the separate transcript cache. Refresh on mount
 * too, because no issue subscription was present while this screen was away.
 */
export const issueActiveTasksOptions = (wsId: string | null, id: string) =>
  queryOptions({
    queryKey: issueKeys.activeTasks(wsId, id),
    queryFn: ({ signal }) => api.listActiveTasksForIssue(id, { signal }),
    enabled: !!wsId && !!id,
    refetchOnMount: "always",
  });

/**
 * All tasks (any status) for an issue — drives the Runs sheet history
 * section. Like active tasks, lifecycle events and re-entry refresh this list.
 */
export const issueTasksOptions = (wsId: string | null, id: string) =>
  queryOptions({
    queryKey: issueKeys.tasks(wsId, id),
    queryFn: ({ signal }) => api.listTasksByIssue(id, { signal }),
    enabled: !!wsId && !!id,
    refetchOnMount: "always",
  });

/**
 * File attachments uploaded to this issue or any of its comments. The
 * mobile markdown renderer reads this list to resolve `mc://file/<id>`
 * URIs in image markdown to a real HTTPS `download_url` that iOS can
 * actually load — see `lib/markdown/markdown-image.tsx`.
 */
export const issueAttachmentsOptions = (wsId: string | null, id: string) =>
  queryOptions({
    queryKey: issueKeys.attachments(wsId, id),
    queryFn: ({ signal }) => api.listAttachments(id, { signal }),
    enabled: !!wsId && !!id,
  });
