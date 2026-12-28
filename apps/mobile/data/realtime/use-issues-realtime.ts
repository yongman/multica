/**
 * Workspace and project issue realtime — listing-level subscription. Mounted globally
 * (workspace-session-lifetime) alongside `useMyIssuesRealtime` so the
 * workspace-wide list stays fresh regardless of which tab is foregrounded.
 *
 * issue:created     — prepend to the workspace list and invalidate the
 *                     target project list for server-defined ordering.
 * issue:updated     — patch display fields, refresh affected memberships.
 * issue:deleted     — strip from the list.
 * issue_labels:changed — handled by `patchIssueLabels` in the shared
 *                     updaters (already patches `list(wsId)` too — see
 *                     `issue-ws-updaters.ts`). No subscription needed
 *                     here because `useMyIssuesRealtime` already drives
 *                     it for every workspace surface.
 * onReconnect       — refresh flat lists and grouped counts since we may have
 *                     missed a create/delete while disconnected.
 *
 * Grouped refreshes restart expanded branches at their first page; collapsed
 * branches stay count-only. This hook is independent of `useMyIssuesRealtime`.
 * Both are listing-level and run in
 * parallel — apps/mobile/CLAUDE.md "Mobile-owned updaters" / "list-level
 * global, per-record per-screen".
 */
import { useQueryClient } from "@tanstack/react-query";
import { issueKeys } from "@/data/queries/issue-keys";
import {
  createIssueInGroups,
  deleteIssueFromGroups,
  refreshIssueGroups,
  updateIssueGroups,
} from "./issue-group-refresh";
import { useWSSubscriptions } from "@/lib/use-ws-subscriptions";
import {
  applyIssueCreated,
  patchIssuesList,
  refreshStaleIssueDetail,
  removeFromIssuesList,
} from "./issue-ws-updaters";

export function useIssuesRealtime() {
  const qc = useQueryClient();

  useWSSubscriptions(
    (ws, wsId) => {
      const invalidateList = () => Promise.all([
        qc.invalidateQueries({ queryKey: issueKeys.list(wsId) }),
        refreshIssueGroups(qc, wsId),
      ]);

      return [
        ws.on("issue:created", (payload) => {
          void createIssueInGroups(qc, wsId, payload.issue);
          applyIssueCreated(qc, wsId, payload.issue);
        }),
        ws.on("issue:updated", (payload) => {
          void updateIssueGroups(qc, wsId, payload.issue, {
            projectChanged: payload.project_changed,
            membershipChanged: payload.status_changed || payload.assignee_changed || payload.priority_changed,
          });
          patchIssuesList(qc, wsId, payload.issue);
          refreshStaleIssueDetail(qc, wsId, payload.issue);
        }),
        ws.on("issue:deleted", (payload) => {
          void deleteIssueFromGroups(qc, wsId, payload.issue_id);
          removeFromIssuesList(qc, wsId, payload.issue_id);
        }),
        ws.onReconnect(invalidateList),
      ];
    },
    [qc],
  );
}
