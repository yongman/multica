/**
 * Comment creation mutation. Mirrors the optimistic + invalidate pattern of
 * apps/mobile/data/mutations/inbox.ts:17 — operates on the flat
 * `TimelineEntry[]` timeline cache (ASC, oldest first; server-side
 * pagination was dropped in #2322).
 *
 * Optimistic strategy:
 *   - Cancel timeline refetches.
 *   - Snapshot the current cache.
 *   - Append a synthetic comment-typed TimelineEntry to the end of the list
 *     (newest position, since the array is ASC).
 *   - On error: roll back to the snapshot.
 *   - On settled: invalidate so the server's real comment row replaces the
 *     synthetic one (real id, real created_at).
 */
import { useSessionMutation } from "@/data/use-session-mutation";
import { hashKey, onlineManager, useQueryClient, type Query, type QueryClient } from "@tanstack/react-query";
import type {
  CreateIssueRequest,
  Issue,
  IssueReaction,
  IssueStatus,
  Label,
  Reaction,
  TimelineEntry,
  UpdateIssueRequest,
} from "@multica/core/types";
import type { AppConfigResponse } from "@multica/core/api/schemas";
import {
  applyCommentDeletion,
  removeCommentSubtree,
} from "@multica/core/issues/comment-deletion";
import { api, type QuickCreateIssueRequest } from "@/data/api";
import { updateIssueLabels, type IssueLabelEdit } from "@/data/issue-edit";
import { isBuiltInIssueStatus, isOpenIssueCategory, issueStatusCategory, statusCategoryOfKey } from "@/lib/issue-status";
import { refreshQuery } from "@/data/realtime/query-refresh";
import { issueKeys } from "@/data/queries/issues";
import { createIssueInGroups, deleteIssueFromGroups, refreshIssueGroups, updateIssueGroups } from "@/data/realtime/issue-group-refresh";
import { issueStatusListOptions } from "@/data/queries/issue-statuses";
import { inboxKeys } from "@/data/queries/inbox";
import { useAuthStore } from "@/data/auth-store";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useFailedCommentsStore } from "@/data/stores/failed-comments-store";
import { refreshInboxList, refreshInboxUnreadSummary } from "@/data/realtime/inbox-ws-updaters";
import {
  commentContentFromTimeline,
  shouldAcceptServerRevision,
} from "@/data/revision";
import {
  acceptIssueDetailPatch,
  advanceCommentRevision,
  invalidateIssueOwnerProjections,
  onIssueAuxiliaryRevision,
  reconcileIssueFullSnapshotRevision,
  commentToTimelineEntry,
  patchIssueLabels,
  replaceCommentTimelineEntry,
  requireIssueDetailRevision,
} from "@/data/realtime/issue-ws-updaters";

export type ToggleCommentReactionVars = {
  commentId: string;
  emoji: string;
  /** Pass the existing Reaction from the entry to indicate this is a remove.
   *  Undefined means "add". Mirrors web's ToggleCommentReactionVars shape so
   *  call sites stay portable across clients. */
  existing?: Reaction;
};

export type ToggleIssueReactionVars = {
  emoji: string;
  /** See above. */
  existing?: IssueReaction;
};

export type CreateCommentVars = {
  content: string;
  /** When set, the new comment is a threaded reply to this comment id. */
  parentId?: string;
  /** Attachment ids previously returned by `useFileAttach.pickAndUpload*`,
   *  filtered by the caller to only those whose `url` is still referenced
   *  in `content`. The server re-parents each attachment from issue-scoped
   *  to comment-scoped so a `DELETE /comment/:id` cascades the attachments
   *  too. Mirrors web's `CommentInput.handleSubmit` `activeIds` derivation
   *  (`packages/views/issues/components/comment-input.tsx:76-78`). */
  attachmentIds?: string[];
};

export function useCreateComment(issueId: string) {
  const qc = useQueryClient();
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const userId = useAuthStore((s) => s.user?.id ?? null);

  return useSessionMutation({
    mutationFn: ({ content, parentId, attachmentIds }: CreateCommentVars) =>
      api.createComment(issueId, content, { parentId, attachmentIds }),
    onMutate: async ({ content, parentId }, session) => {
      const key = issueKeys.timeline(wsId, issueId);
      await qc.cancelQueries({ queryKey: key });
      session.assertCurrentSession();
      const prev = qc.getQueryData<TimelineEntry[]>(key);
      if (!userId) return { prev, key, optimisticId: null };

      const optimisticId = `optimistic-${Date.now()}`;
      const optimistic: TimelineEntry = {
        type: "comment",
        id: optimisticId,
        actor_type: "member",
        actor_id: userId,
        content,
        parent_id: parentId ?? null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        comment_type: "comment",
        reactions: [],
        attachments: [],
      };

      // ASC list: new comment goes to the end (newest position on screen).
      qc.setQueryData<TimelineEntry[]>(key, (old) =>
        old ? [...old, optimistic] : [optimistic],
      );

      return { prev, key, optimisticId };
    },
    onError: (err, vars, ctx) => {
      // Deliberately do NOT roll back here — the optimistic entry stays in
      // the cache so the user sees an inline "Failed · Retry · Discard"
      // affordance instead of having their typed comment vanish into a
      // toast. The matching failed-comments store entry carries the
      // payload needed to re-fire the same submission. Note: this is the
      // only mutation in the issues file that intentionally avoids
      // rollback — every other path treats error as "undo the optimism".
      if (ctx?.optimisticId) {
        useFailedCommentsStore.getState().markFailed(ctx.optimisticId, {
          content: vars.content,
          parentId: vars.parentId,
          attachmentIds: vars.attachmentIds,
          error: err instanceof Error ? err.message : "Send failed",
        });
      }
    },
    // Invalidate only on success — the failed-comment path needs the cache
    // to keep its optimistic entry so the inline retry UI has something to
    // render against. The success refetch replaces the synthetic id with
    // the server-issued one (same ASC bottom position).
    onSuccess: (comment) => {
      if (wsId) {
        onIssueAuxiliaryRevision(qc, wsId, issueId, comment.issue_revision);
      }
      qc.invalidateQueries({
        queryKey: issueKeys.timeline(wsId, issueId),
      });
      qc.invalidateQueries({
        queryKey: issueKeys.attachments(wsId, issueId),
      });
    },
  });
}

/**
 * Drop a failed-but-still-rendered optimistic comment from both the cache
 * and the failed-comments store. Mirrors the Discard half of the inline
 * "Failed · Retry · Discard" affordance on a failed CommentBody.
 */
export function discardFailedComment(
  qc: ReturnType<typeof useQueryClient>,
  wsId: string,
  issueId: string,
  optimisticId: string,
) {
  qc.setQueryData<TimelineEntry[]>(
    issueKeys.timeline(wsId, issueId),
    (old) => (old ? old.filter((e) => e.id !== optimisticId) : old),
  );
  useFailedCommentsStore.getState().clear(optimisticId);
}

/**
 * Toggle a reaction on a comment. Cache target is the timeline infinite
 * query — comment reactions ride on `TimelineEntry.reactions[]` inside each
 * page.entries, so no separate query is involved.
 *
 * Optimistic strategy mirrors useCreateComment: cancel → snapshot → mutate
 * cache → on error rollback → on settle invalidate (so the synthetic
 * reaction id is replaced by the server's real id).
 *
 * Argument shape mirrors web's `ToggleCommentReactionVars` so the eventual
 * migration to the web pattern (useMutationState-derived optimistic state,
 * once WS lands) does not require changing trigger code.
 */
export function useToggleCommentReaction(issueId: string) {
  const qc = useQueryClient();
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const userId = useAuthStore((s) => s.user?.id ?? null);

  return useSessionMutation({
    mutationKey: ["toggleCommentReaction", issueId] as const,
    mutationFn: async ({
      commentId,
      emoji,
      existing,
    }: ToggleCommentReactionVars) => {
      if (existing) {
        await api.removeReaction(commentId, emoji);
        return null;
      }
      return api.addReaction(commentId, emoji);
    },
    onMutate: async ({ commentId, emoji, existing }, session) => {
      const key = issueKeys.timeline(wsId, issueId);
      await qc.cancelQueries({ queryKey: key });
      session.assertCurrentSession();
      const prev = qc.getQueryData<TimelineEntry[]>(key);
      if (!userId) return { prev, key };

      qc.setQueryData<TimelineEntry[]>(key, (old) => {
        if (!old) return old;
        return old.map((entry) => {
          if (entry.id !== commentId) return entry;
          const reactions = entry.reactions ?? [];
          if (existing) {
            return {
              ...entry,
              reactions: reactions.filter((r) => r.id !== existing.id),
            };
          }
          const optimistic: Reaction = {
            id: `optimistic-${emoji}-${Date.now()}`,
            comment_id: commentId,
            actor_type: "member",
            actor_id: userId,
            emoji,
            created_at: new Date().toISOString(),
          };
          return { ...entry, reactions: [...reactions, optimistic] };
        });
      });
      return { prev, key };
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.prev !== undefined && ctx.key) {
        qc.setQueryData(ctx.key, ctx.prev);
      }
    },
    onSuccess: (reaction, vars) => {
      if (reaction && wsId) {
        advanceCommentRevision(
          qc,
          wsId,
          issueId,
          vars.commentId,
          reaction.comment_revision,
        );
      }
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: issueKeys.timeline(wsId, issueId) });
    },
  });
}

/**
 * Edit an existing comment. Replaces `content` (and optionally
 * `attachment_ids`) on the server and patches the matching TimelineEntry
 * in the timeline cache. Mirrors web `useEditComment` semantics.
 *
 * Server returns the full updated Comment; we map it into the timeline's
 * TimelineEntry shape (`type: "comment"`, the rest of Comment fields flat).
 */
export function useEditComment(issueId: string) {
  const qc = useQueryClient();
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);

  return useSessionMutation({
    mutationFn: ({
      commentId,
      content,
      attachmentIds,
    }: {
      commentId: string;
      content: string;
      attachmentIds?: string[];
    }) => {
      const timeline = qc.getQueryData<TimelineEntry[]>(
        issueKeys.timeline(wsId, issueId),
      );
      return api.updateComment(
        commentId,
        content,
        attachmentIds,
        commentContentFromTimeline(timeline, commentId),
      );
    },
    onMutate: async ({ commentId, content }, session) => {
      const key = issueKeys.timeline(wsId, issueId);
      await qc.cancelQueries({ queryKey: key });
      session.assertCurrentSession();
      const prev = qc.getQueryData<TimelineEntry[]>(key);
      qc.setQueryData<TimelineEntry[]>(key, (old) =>
        old?.map((entry) =>
          entry.type === "comment" && entry.id === commentId
            ? {
                ...entry,
                content,
                updated_at: new Date().toISOString(),
              }
            : entry,
        ),
      );
      return { prev, key };
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.prev !== undefined && ctx.key) {
        qc.setQueryData(ctx.key, ctx.prev);
      }
    },
    onSuccess: (comment) => {
      if (wsId) {
        replaceCommentTimelineEntry(
          qc,
          wsId,
          issueId,
          commentToTimelineEntry(comment),
        );
      }
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: issueKeys.timeline(wsId, issueId) });
    },
  });
}

/**
 * Whether the server keeps a deleted comment's replies (#8296). Older servers
 * omit `comment_delete_keep_replies_supported` and delete the replies too, so
 * anything but an explicit `true` — including a config that has not loaded —
 * selects the legacy warning. The menu waits for config before offering delete.
 */
export function commentDeleteKeepsReplies(
  config: AppConfigResponse | undefined,
): boolean {
  return config?.comment_delete_keep_replies_supported === true;
}

type DeleteCommentTarget = {
  wsId: string;
  issueId: string;
  commentId: string;
  keepReplies: boolean;
};

export function useDeleteComment(issueId: string, commentId: string) {
  const qc = useQueryClient();
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const mutationKey = ["deleteComment", wsId, issueId, commentId];

  const mutation = useSessionMutation({
    mutationKey,
    // A destructive confirmation must never resume later on reconnect.
    networkMode: "always",
    retry: false,
    mutationFn: async (target: DeleteCommentTarget) => {
      if (useWorkspaceStore.getState().currentWorkspaceId !== target.wsId || !onlineManager.isOnline()) {
        throw new Error("Comment deletion context is unavailable");
      }
      await api.deleteComment(target.commentId, {
        workspaceId: target.wsId,
        keepReplies: target.keepReplies,
      });
    },
    // A recycled row can change the observer's options while the request is
    // pending. Only the invocation variables identify the confirmed timeline.
    onSuccess: (_, target) => {
      const key = issueKeys.timeline(target.wsId, target.issueId);
      qc.setQueryData<TimelineEntry[]>(key, (old) => {
        if (!old) return old;
        return target.keepReplies
          ? applyCommentDeletion(old, target.commentId, new Date().toISOString())
          : removeCommentSubtree(old, target.commentId);
      });
    },
    onSettled: (_, _error, target) => {
      const { wsId, issueId } = target;
      if (useWorkspaceStore.getState().currentWorkspaceId !== wsId) {
        // Refetch on return, when the active workspace header matches again.
        void qc.invalidateQueries({ queryKey: issueKeys.all(wsId), refetchType: "none" });
        return;
      }
      // A 204 carries no issue revision. A timeout or 404 can also mean that
      // the server already removed the comment. Reconcile from the server.
      invalidateIssueOwnerProjections(qc, wsId, issueId);
      void refreshIssueGroups(qc, wsId);
      void refreshQuery(qc, issueKeys.timeline(wsId, issueId));
      void refreshQuery(qc, issueKeys.attachments(wsId, issueId));
    },
  });

  return {
    ...mutation,
    // Synchronous across rapid taps and multiple mounted copies of the row.
    isDeleting: () => qc.isMutating({ mutationKey }) > 0,
  };
}

/**
 * Resolve / unresolve a comment thread (root comments only — server rejects
 * the call on a reply). Toggle is driven by the `resolved` boolean param:
 * true → POST /resolve, false → DELETE /resolve. Mirrors web
 * `useResolveComment(commentId, resolved)` semantics.
 *
 * Optimistic patch sets `resolved_at` to now (or null on unresolve) so the
 * UI flips immediately; server response replaces with authoritative values.
 */
export function useResolveComment(issueId: string) {
  const qc = useQueryClient();
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);

  return useSessionMutation({
    mutationFn: ({
      commentId,
      resolved,
    }: {
      commentId: string;
      resolved: boolean;
    }) =>
      resolved
        ? api.resolveComment(commentId)
        : api.unresolveComment(commentId),
    onMutate: async ({ commentId, resolved }, session) => {
      const key = issueKeys.timeline(wsId, issueId);
      await qc.cancelQueries({ queryKey: key });
      session.assertCurrentSession();
      const prev = qc.getQueryData<TimelineEntry[]>(key);
      const now = resolved ? new Date().toISOString() : null;
      qc.setQueryData<TimelineEntry[]>(key, (old) =>
        old?.map((entry) =>
          entry.type === "comment" && entry.id === commentId
            ? { ...entry, resolved_at: now }
            : entry,
        ),
      );
      return { prev, key };
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.prev !== undefined && ctx.key) {
        qc.setQueryData(ctx.key, ctx.prev);
      }
    },
    onSuccess: (comment) => {
      if (wsId) {
        replaceCommentTimelineEntry(
          qc,
          wsId,
          issueId,
          commentToTimelineEntry(comment),
        );
      }
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: issueKeys.timeline(wsId, issueId) });
    },
  });
}

/**
 * Toggle a reaction on the issue itself. Cache target is the issue detail
 * query — Issue.reactions is an optional array on the Issue object.
 *
 * Mobile reads issue reactions directly off the detail cache, as web does.
 * Single source of truth, less code, fewer requests.
 */
export function useToggleIssueReaction(issueId: string) {
  const qc = useQueryClient();
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const userId = useAuthStore((s) => s.user?.id ?? null);

  return useSessionMutation({
    mutationKey: ["toggleIssueReaction", issueId] as const,
    mutationFn: async ({ emoji, existing }: ToggleIssueReactionVars) => {
      if (existing) {
        await api.removeIssueReaction(issueId, emoji);
        return null;
      }
      return api.addIssueReaction(issueId, emoji);
    },
    onMutate: async ({ emoji, existing }, session) => {
      const key = issueKeys.detail(wsId, issueId);
      await qc.cancelQueries({ queryKey: key });
      session.assertCurrentSession();
      const prev = qc.getQueryData<Issue>(key);
      if (!userId || !prev) return { prev, key };

      const reactions = prev.reactions ?? [];
      let nextReactions: IssueReaction[];
      if (existing) {
        nextReactions = reactions.filter((r) => r.id !== existing.id);
      } else {
        const optimistic: IssueReaction = {
          id: `optimistic-${emoji}-${Date.now()}`,
          issue_id: issueId,
          actor_type: "member",
          actor_id: userId,
          emoji,
          created_at: new Date().toISOString(),
        };
        nextReactions = [...reactions, optimistic];
      }
      qc.setQueryData<Issue>(key, { ...prev, reactions: nextReactions });
      return { prev, key };
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.prev !== undefined && ctx.key) {
        qc.setQueryData(ctx.key, ctx.prev);
      }
    },
    onSuccess: (reaction) => {
      if (reaction && wsId) {
        onIssueAuxiliaryRevision(
          qc,
          wsId,
          issueId,
          reaction.issue_revision,
          "issue_reactions",
        );
      }
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: issueKeys.detail(wsId, issueId) });
    },
  });
}

/**
 * Keeps `status_category` consistent with an optimistic `status` write
 * (MUL-6243).
 *
 * A cached issue looks like `{status: "todo", status_category: "unstarted"}` while a
 * patch carries only `{status: "human_review"}`, so a bare spread would leave
 * the STALE category on an issue that no longer behaves that way — and category
 * is what every list groups on. A custom key this response cannot resolve gets
 * `undefined` rather than the inherited value: unresolvable is honest, stale is
 * not, and `issueColumnCategory` falls back from there. The server's full
 * response lands moments later and settles it either way.
 */
function statusCategoryPatch(status: IssueStatus | undefined): Partial<Issue> {
  if (status === undefined) return {};
  return {
    status_category: isBuiltInIssueStatus(status) ? statusCategoryOfKey(status) : undefined,
  };
}

type IssueEdit = {
  prev: Issue;
  patch: Partial<Issue>;
  refreshDetail: boolean;
};

// Keep write order across picker instances, scoped to this detail query's lifetime.
const pendingIssueEdits = new WeakMap<Query<Issue>, IssueEdit[]>();

function rollbackIssueEdit(qc: QueryClient, query: Query<Issue>, edit: IssueEdit, later: IssueEdit[]) {
  const current = query.state.data;
  if (!current || current.revision !== edit.prev.revision) return;

  const rollback: Partial<Issue> = {};
  for (const field of Object.keys(edit.patch) as (keyof Issue)[]) {
    // Status and its derived category always change together.
    if (field === "status_category") continue;
    const next = later.find((other) => Object.hasOwn(other.patch, field));
    const target = next?.prev ?? current;
    if (target.revision !== edit.prev.revision || target[field] !== edit.patch[field]) continue;
    if (field === "status" && target.status_category !== edit.patch.status_category) continue;

    const restore = field === "status"
      ? { status: edit.prev.status, status_category: edit.prev.status_category }
      : { [field]: edit.prev[field] };
    // A later edit owns the visible value. If it fails too, it must roll
    // back past this failed edit, even if both selected the same status.
    if (next) next.prev = { ...target, ...restore };
    else Object.assign(rollback, restore);
  }
  if (Object.keys(rollback).length) qc.setQueryData(query.queryKey, { ...current, ...rollback });
}

function settleIssueEdit(qc: QueryClient, query: Query<Issue>, edit: IssueEdit, failed: boolean) {
  const pending = pendingIssueEdits.get(query);
  if (!pending) return;
  const index = pending.indexOf(edit);
  if (index < 0) return;
  pending.splice(index, 1);
  if (!pending.length) pendingIssueEdits.delete(query);
  if (failed) rollbackIssueEdit(qc, query, edit, pending.slice(index));
  return edit.prev;
}

// Flat lists are sorted by position and scoped by workspace, project or
// involvement. Only replace an existing row when membership and order are
// known. Workflow handoffs and concurrent list fetches still need a refresh.
function sameListPosition(a: Issue, b: Issue) {
  return a.position === b.position && a.project_id === b.project_id &&
    a.assignee_type === b.assignee_type && a.assignee_id === b.assignee_id;
}

function syncIssueLists(qc: QueryClient, wsId: string | null, confirmed?: { previous: Issue; server: Issue }) {
  // Inspect each list once before applying the PUT to any of them. Even a
  // list awaiting refresh may have seen a newer revision while detail was closed.
  const lists = [issueKeys.myAll(wsId), issueKeys.list(wsId)]
    .flatMap((queryKey) => qc.getQueryCache().findAll({ queryKey }))
    .map((query) => {
      const issues = confirmed ? qc.getQueryData<Issue[]>(query.queryKey) : undefined;
      const index = issues?.findIndex((issue) =>
        issue.id === confirmed?.server.id && issue.workspace_id === wsId,
      ) ?? -1;
      return { query, issues, index, row: issues?.[index] };
    });
  let newerRevision: number | undefined;
  for (const { row } of lists) {
    if (row?.revision !== undefined &&
        shouldAcceptServerRevision(newerRevision ?? confirmed?.server.revision, row.revision)) {
      newerRevision = row.revision;
    }
  }

  for (const { query, issues, index, row } of lists) {
    if (query.state.fetchStatus !== "idle") {
      // Invalidation alone can reuse a first load that predates the write.
      void refreshQuery(qc, query.queryKey);
      continue;
    }
    if (!confirmed || newerRevision !== undefined || query.state.isInvalidated || !issues || !row) {
      void qc.invalidateQueries({ queryKey: query.queryKey, exact: true });
      continue;
    }
    const { previous, server } = confirmed;
    if (!sameListPosition(previous, server) || !sameListPosition(row, server) ||
        (row.revision !== previous.revision && row.revision !== server.revision)) {
      void qc.invalidateQueries({ queryKey: query.queryKey, exact: true });
      continue;
    }
    // The matching WebSocket snapshot may have arrived before the HTTP reply.
    if (row.revision === server.revision && row.status === server.status) continue;
    const next = issues.slice();
    next[index] = { ...row, ...server };
    qc.setQueryData(query.queryKey, next);
  }
  return newerRevision;
}

export const issueUpdateKey = (wsId: string | null, issueId: string) =>
  ["updateIssue", wsId, issueId] as const;

/** Merge predictable edits optimistically. Only the server resolves description
 * bases, hidden media markers and workflow side effects. */
export function useUpdateIssue(issueId: string, { requireOpen = false } = {}) {
  const qc = useQueryClient();
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);

  return useSessionMutation({
    mutationKey: issueUpdateKey(wsId, issueId),
    mutationFn: async (patch: UpdateIssueRequest, session) => {
      if (!wsId || useWorkspaceStore.getState().currentWorkspaceId !== wsId) {
        throw new Error("Workspace changed");
      }
      if (!requireOpen) return api.updateIssue(issueId, patch);
      const current = await api.getIssue(issueId);
      session.assertCurrentSession();
      if (useWorkspaceStore.getState().currentWorkspaceId !== wsId) {
        throw new Error("Workspace changed");
      }
      if (current.id !== issueId) throw new Error("Issue is unavailable");

      const category = issueStatusCategory(current) ?? issueStatusCategory({
        status: current.status,
        status_category: qc.getQueryData(issueStatusListOptions(wsId).queryKey)
          ?.find((entry) => entry.key === current.status)?.category,
      });
      if (!isOpenIssueCategory(category)) return current;
      return api.updateIssue(issueId, { ...patch, expected_revision: current.revision });
    },
    onMutate: async (patch, session) => {
      if (requireOpen) return;
      const key = issueKeys.detail(wsId, issueId);
      await qc.cancelQueries({ queryKey: key });
      session.assertCurrentSession();
      if (useWorkspaceStore.getState().currentWorkspaceId !== wsId) {
        throw new Error("Workspace changed");
      }
      const query = qc.getQueryCache().get<Issue>(hashKey(key));
      const prev = query?.state.data;
      if (!query || !prev) return;
      const {
        description: _description,
        description_base: _descriptionBase,
        title_base: _titleBase,
        expected_revision: _expectedRevision,
        blocked_by: _blockedBy,
        remove_blocked_by: _removeBlockedBy,
        attachment_ids: _attachmentIds,
        suppress_run: _suppressRun,
        stop_previous_assignee_runs: _stopPreviousAssigneeRuns,
        enter_workflow_step: _enterWorkflowStep,
        duplicate_of_issue_id: _duplicateOfIssueId,
        ...optimisticPatch
      } = patch;
      const edit: IssueEdit = {
        prev,
        patch: { ...optimisticPatch, ...statusCategoryPatch(patch.status) },
        refreshDetail: query.state.isInvalidated,
      };
      const pending = pendingIssueEdits.get(query) ?? [];
      pending.push(edit);
      pendingIssueEdits.set(query, pending);
      qc.setQueryData<Issue>(key, { ...prev, ...edit.patch });
      return edit;
    },
    onSuccess: (server, patch, context) => {
      if (useWorkspaceStore.getState().currentWorkspaceId !== wsId) return;
      void updateIssueGroups(qc, wsId, server, {
        previous: context?.prev,
        projectChanged: patch.project_id !== undefined &&
          (!context?.prev || context.prev.project_id !== server.project_id),
      });
      const key = issueKeys.detail(wsId, issueId);
      const query = qc.getQueryCache().get<Issue>(hashKey(key));
      // A partial PUT response cannot satisfy an outstanding detail invalidation.
      if (context && query?.state.isInvalidated) context.refreshDetail = true;
      qc.setQueryData<Issue>(key, (current) => {
        // An offline write can outlive its detail. Never seed a missing detail
        // or apply the old edit to a replacement query with the same key.
        if (!query || !current) return undefined;
        if (context && !pendingIssueEdits.get(query)?.includes(context)) return undefined;
        // Returning the cached object would clear a pending invalidation.
        if (!shouldAcceptServerRevision(current.revision, server.revision) ||
            !acceptIssueDetailPatch(query, server.revision)) return undefined;
        // UpdateIssue omits labels, reactions and detail-only fields. Preserve
        // these just as the matching issue:updated event does.
        return { ...current, ...server };
      });
      if (wsId) {
        reconcileIssueFullSnapshotRevision(
          qc,
          wsId,
          issueId,
          server.revision,
        );
        if (patch.status === "done") {
          void refreshInboxList(qc, wsId);
          void refreshInboxUnreadSummary(qc);
        }
      }
    },
    onSettled: (server, _error, patch, context) => {
      const key = issueKeys.detail(wsId, issueId);
      const query = qc.getQueryCache().get<Issue>(hashKey(key));
      // Only the query that held this edit can confirm it without a full read.
      const previous = query && context && settleIssueEdit(qc, query, context, !server);
      if (useWorkspaceStore.getState().currentWorkspaceId !== wsId) {
        void qc.invalidateQueries({ queryKey: issueKeys.all(wsId), refetchType: "none" });
        return;
      }
      // The last pending write will reconcile the detail. An earlier failure's
      // refetch could otherwise replace a selection still being saved.
      if (!server && query && pendingIssueEdits.has(query)) return;
      const detail = query?.state;
      const current = detail?.data;
      const confirmed = wsId && patch.status !== undefined && Object.keys(patch).length === 1 &&
        previous?.revision !== undefined && server?.revision !== undefined &&
        server.id === issueId && server.revision === previous.revision + 1 &&
        current?.revision === server.revision && current.status === server.status
        ? { previous, server }
        : undefined;

      const newerRevision = syncIssueLists(qc, wsId, confirmed);
      if (query && newerRevision !== undefined) requireIssueDetailRevision(qc, query, newerRevision);
      const refreshDetail = query?.state.isInvalidated || context?.refreshDetail;
      if (query && (query.state.fetchStatus !== "idle" || (refreshDetail && query.isActive()))) {
        void refreshQuery(qc, key);
      } else if (!confirmed || refreshDetail) {
        void qc.invalidateQueries({ queryKey: key, exact: true });
      }
    },
  });
}

function useIssueLabelMutation<T extends IssueLabelEdit>(
  issueId: string,
  action: "attachLabel" | "detachLabel",
) {
  const qc = useQueryClient();
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const key = issueKeys.detail(wsId, issueId);

  return useSessionMutation({
    mutationKey: [action, wsId, issueId] as const,
    mutationFn: (edit: T) => "label" in edit
      ? api.attachLabel(issueId, edit.label.id)
      : api.detachLabel(issueId, edit.labelId),
    onMutate: async (variables, session) => {
      await qc.cancelQueries({ queryKey: key });
      session.assertCurrentSession();
      const edit = { ...variables };
      updateIssueLabels(qc, key, edit, "apply");
      return { key, edit };
    },
    onError: (_err, _vars, ctx) => {
      if (ctx) updateIssueLabels(qc, ctx.key, ctx.edit, "rollback");
    },
    onSuccess: (server) => {
      if (wsId) {
        patchIssueLabels(qc, wsId, issueId, server.labels, server.issue_revision);
      }
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: key });
    },
  });
}

export function useAttachLabel(issueId: string) {
  return useIssueLabelMutation<{ label: Label }>(issueId, "attachLabel");
}

export function useDetachLabel(issueId: string) {
  return useIssueLabelMutation<{ labelId: string }>(issueId, "detachLabel");
}

/**
 * Issue creation mutation. No optimistic insert — the my-issues list is
 * status-bucketed + scope-filtered (assigned/created/agents), so optimism
 * needs to decide which bucket + scope the row lands in, with rollback.
 * Invalidation is simpler and the hosted server returns in <300ms.
 *
 * Invalidates:
 *  - the parent's children when creating a sub-issue
 *  - project issue list when a project was selected
 *  - issueKeys.myAll(wsId)        my-issues list (all three scopes)
 *  - inboxKeys.all(wsId)          inbox (assignment notification if any) —
 *                                 prefix-matches the inbox list key
 */
export function useCreateIssue() {
  const qc = useQueryClient();
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);

  return useSessionMutation({
    mutationFn: (body: CreateIssueRequest) => api.createIssue(body),
    onSuccess: (issue, { project_id }) => {
      void createIssueInGroups(qc, wsId, issue);
      if (issue.parent_issue_id) {
        void refreshQuery(qc, issueKeys.children(wsId, issue.parent_issue_id));
      }
      if (project_id) {
        qc.invalidateQueries({ queryKey: issueKeys.projectList(wsId, project_id), exact: true });
      }
      qc.invalidateQueries({ queryKey: issueKeys.myAll(wsId) });
      qc.invalidateQueries({ queryKey: inboxKeys.all(wsId) });
    },
  });
}

export function useQuickCreateIssue() {
  return useSessionMutation({
    mutationFn: (body: QuickCreateIssueRequest) => api.quickCreateIssue(body),
    networkMode: "always",
  });
}

/**
 * Keep the issue visible until the server confirms deletion. A rejected delete
 * leaves list, detail, timeline and run caches intact for retry.
 */
export function useDeleteIssue() {
  const qc = useQueryClient();
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);

  return useSessionMutation({
    mutationFn: (id: string) => api.deleteIssue(id),
    onSuccess: async (_data, id, _result, session) => {
      const listKey = issueKeys.list(wsId);
      const myAllKey = issueKeys.myAll(wsId);
      await Promise.all([
        qc.cancelQueries({ queryKey: listKey }),
        qc.cancelQueries({ queryKey: myAllKey }),
      ]);
      session.assertCurrentSession();
      void deleteIssueFromGroups(qc, wsId, id);
      qc.setQueryData<Issue[]>(listKey, (old) =>
        old ? old.filter((issue) => issue.id !== id) : old,
      );
      qc.setQueriesData<Issue[]>({ queryKey: myAllKey }, (old) =>
        old ? old.filter((issue) => issue.id !== id) : old,
      );
      qc.removeQueries({ queryKey: issueKeys.detail(wsId, id) });
      qc.removeQueries({ queryKey: issueKeys.timeline(wsId, id) });
      qc.removeQueries({ queryKey: issueKeys.activeTasks(wsId, id) });
      qc.removeQueries({ queryKey: issueKeys.tasks(wsId, id) });
      qc.invalidateQueries({ queryKey: listKey });
      qc.invalidateQueries({ queryKey: myAllKey });
    },
  });
}

export function useCancelTask(issueId: string) {
  const qc = useQueryClient();
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);

  return useSessionMutation({
    mutationFn: (taskId: string) => api.cancelTaskById(taskId),
    // Pending mutation options can change when the workspace changes.
    onMutate: () => ({
      activeKey: issueKeys.activeTasks(wsId, issueId),
      tasksKey: issueKeys.tasks(wsId, issueId),
    }),
    onSettled: (_data, _err, _taskId, context) => {
      if (!context) return;
      qc.invalidateQueries({ queryKey: context.activeKey });
      qc.invalidateQueries({ queryKey: context.tasksKey });
    },
  });
}
