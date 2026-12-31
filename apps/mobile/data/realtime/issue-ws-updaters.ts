/**
 * Mobile-owned issue cache patchers, called by record and listing subscriptions.
 * Use mobile's key factories and cache shapes rather than web's bucketed caches.
 * Detail stores an Issue; timelines store chronological TimelineEntry arrays;
 * My Issues stores one Issue array per scope/filter and patches all matching keys;
 * the workspace list stores a single client-filtered Issue array.
 */
import { questionFields } from "../question";
import { questionScope, reconcileQuestion, useQuestionDrafts } from "../stores/question-drafts-store";
import {
  hashKey,
  type Query,
  type QueryCache,
  type QueryCacheNotifyEvent,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import type {
  Comment,
  Issue,
  IssueReaction,
  Label,
  Reaction,
  TimelineEntry,
} from "@multica/core/types";
import { issueKeys } from "@/data/queries/issue-keys";
import { shouldAcceptServerRevision } from "@/data/revision";
import { patchGroupedIssueLabels } from "./issue-group-refresh";
import { refreshQuery } from "./query-refresh";

type TimelinePredicate = (entry: TimelineEntry) => boolean;
type TimelineMutate = (entry: TimelineEntry) => TimelineEntry;

const auxiliaryIssueRevisions = new WeakMap<QueryClient, Map<string, number>>();

type AuxiliaryIssueProjection = "generic" | "labels" | "issue_reactions";

function auxiliaryIssueRevisionPrefix(wsId: string, issueId: string) {
  return `${wsId}:${issueId}:`;
}

function auxiliaryIssueRevisionKey(
  wsId: string,
  issueId: string,
  projection: AuxiliaryIssueProjection,
) {
  return `${auxiliaryIssueRevisionPrefix(wsId, issueId)}${projection}`;
}

function recordAuxiliaryIssueRevision(
  qc: QueryClient,
  wsId: string,
  issueId: string,
  revision: number,
  projection: AuxiliaryIssueProjection,
) {
  let revisions = auxiliaryIssueRevisions.get(qc);
  if (!revisions) {
    revisions = new Map();
    auxiliaryIssueRevisions.set(qc, revisions);
  }
  const key = auxiliaryIssueRevisionKey(wsId, issueId, projection);
  if ((revisions.get(key) ?? 0) < revision) revisions.set(key, revision);
}

function isOlderThanRecordedAuxiliaryProjection(
  qc: QueryClient,
  wsId: string,
  issueId: string,
  revision: number | undefined,
  projection: AuxiliaryIssueProjection,
) {
  if (revision === undefined) return false;
  const recorded = auxiliaryIssueRevisions
    .get(qc)
    ?.get(auxiliaryIssueRevisionKey(wsId, issueId, projection));
  return recorded !== undefined && revision < recorded;
}

export function reconcileIssueFullSnapshotRevision(
  qc: QueryClient,
  wsId: string,
  issueId: string,
  fullRevision: number | undefined,
) {
  if (fullRevision === undefined) return;
  const revisions = auxiliaryIssueRevisions.get(qc);
  if (!revisions) return;
  const prefix = auxiliaryIssueRevisionPrefix(wsId, issueId);
  let newestAuxiliaryRevision: number | undefined;
  for (const [key, revision] of revisions) {
    if (!key.startsWith(prefix)) continue;
    if (fullRevision >= revision) {
      revisions.delete(key);
    } else if (
      newestAuxiliaryRevision === undefined ||
      revision > newestAuxiliaryRevision
    ) {
      newestAuxiliaryRevision = revision;
    }
  }
  if (newestAuxiliaryRevision !== undefined) {
    invalidateStaleIssueOwnerProjections(
      qc,
      wsId,
      issueId,
      newestAuxiliaryRevision,
    );
  }
}

function acceptsRevision(current: number | undefined, incoming: number | undefined) {
  if (current === undefined) return true;
  return incoming !== undefined && incoming >= current;
}

// Issue detail cache (single Issue per id)

// The cached revision is enough until a row reveals a newer snapshot. Keep
// that requirement on the exact query, even if the source page goes away.
type PendingDetail = { maxObservedRevision: number; readRevision?: number };
const pendingDetails = new WeakMap<Query<Issue>, PendingDetail>();
const watchedCaches = new WeakSet<QueryCache>();

// Structural sharing may retain a newer WS patch in place of an older GET.
// Compare the actual response at commit, before retiring the requirement.
export function recordIssueDetailRead(qc: QueryClient, key: QueryKey, issue: Issue) {
  const query = qc.getQueryCache().get<Issue>(hashKey(key));
  if (!query) return;
  const pending = pendingDetails.get(query);
  if (!pending) return;
  const current = query.state.data;
  pending.readRevision = current?.id === issue.id && current.workspace_id === issue.workspace_id
    ? issue.revision
    : undefined;
}

function preservePendingDetailRefresh(event: QueryCacheNotifyEvent) {
  if (event.type !== "updated") return;
  const { query, action } = event;
  if (action.type !== "success" && action.type !== "setState") return;
  const pending = pendingDetails.get(query);
  if (!pending) return;

  // Manual patches reset invalidation, as can restoring a cancelled fetch.
  // Only a completed detail read can supply all the missing fields.
  if (action.type === "success" && !action.manual &&
      acceptsRevision(pending.maxObservedRevision, pending.readRevision)) {
    pendingDetails.delete(query);
  } else {
    query.invalidate();
  }
}

/** Return whether an active detail needs a new read for this revision. */
export function requireIssueDetailRevision(qc: QueryClient, query: Query<Issue>, revision: number) {
  const pending = pendingDetails.get(query);
  if (pending && pending.maxObservedRevision >= revision) {
    return pending.maxObservedRevision === revision && query.state.fetchStatus === "idle";
  }
  pendingDetails.set(query, { maxObservedRevision: revision });
  const cache = qc.getQueryCache();
  if (!watchedCaches.has(cache)) {
    watchedCaches.add(cache);
    cache.subscribe(preservePendingDetailRefresh);
  }
  query.invalidate();
  return true;
}

/** A partial WS or PUT snapshot can raise a pending revision, never lower it. */
export function acceptIssueDetailPatch(query: Query<Issue> | undefined, revision: number | undefined) {
  const pending = query && pendingDetails.get(query);
  if (!pending) return true;
  if (revision === undefined || revision < pending.maxObservedRevision) return false;
  pending.maxObservedRevision = revision;
  return true;
}

/** A list row can prove detail is stale, but cannot replace detail-only fields. */
export function refreshStaleIssueDetail(
  qc: QueryClient,
  wsId: string | null,
  row: Pick<Issue, "id" | "workspace_id" | "revision">,
) {
  if (!wsId || row.workspace_id !== wsId || row.revision === undefined) return;
  const key = issueKeys.detail(wsId, row.id);
  const query = qc.getQueryCache().get<Issue>(hashKey(key));
  const detail = query?.state.data;
  if (!query || !detail || detail.id !== row.id || detail.workspace_id !== wsId ||
      !shouldAcceptServerRevision(detail.revision, row.revision)) return;

  const revision = row.revision;
  if (!query.isActive() && query.state.fetchStatus === "idle") {
    requireIssueDetailRevision(qc, query, revision);
    return;
  }
  // The screen's listener can still apply this same event synchronously.
  // Only replace an overlapping read if the detail is still behind.
  void Promise.resolve().then(() => {
    if (qc.getQueryCache().get(query.queryHash) === query &&
        shouldAcceptServerRevision(query.state.data?.revision, revision) &&
        requireIssueDetailRevision(qc, query, revision)) {
      void refreshQuery(qc, key);
    }
  });
}

export function patchIssueDetail(
  qc: QueryClient,
  wsId: string,
  partial: Partial<Issue> & { id: string },
) {
  const key = issueKeys.detail(wsId, partial.id);
  const query = qc.getQueryCache().get<Issue>(hashKey(key));
  if (partial.revision === undefined) {
    qc.invalidateQueries({ queryKey: key });
  }
  const current = query?.state.data;
  if (current && acceptsRevision(current.revision, partial.revision) &&
      acceptIssueDetailPatch(query, partial.revision)) {
    qc.setQueryData<Issue>(key, { ...current, ...partial });
  }
  reconcileIssueFullSnapshotRevision(qc, wsId, partial.id, partial.revision);
}

export function onIssueAuxiliaryRevision(
  qc: QueryClient,
  wsId: string,
  issueId: string,
  revision: number | undefined,
  projection: AuxiliaryIssueProjection = "generic",
) {
  if (revision === undefined) return;
  recordAuxiliaryIssueRevision(qc, wsId, issueId, revision, projection);
  invalidateStaleIssueOwnerProjections(qc, wsId, issueId, revision);
}

function invalidateIssueOwnerProjectionsWhere(
  qc: QueryClient,
  wsId: string,
  issueId: string,
  shouldInvalidate: (issue: Issue | undefined) => boolean,
) {
  const detailKey = issueKeys.detail(wsId, issueId);
  if (shouldInvalidate(qc.getQueryData<Issue>(detailKey))) {
    qc.invalidateQueries({ queryKey: detailKey, exact: true });
  }
  for (const queryKey of [issueKeys.myAll(wsId), issueKeys.list(wsId)]) {
    for (const [key, data] of qc.getQueriesData<Issue[]>({ queryKey })) {
      if (data?.some((issue) => issue.id === issueId && shouldInvalidate(issue))) {
        qc.invalidateQueries({ queryKey: key, exact: true });
      }
    }
  }
}

function invalidateStaleIssueOwnerProjections(
  qc: QueryClient,
  wsId: string,
  issueId: string,
  revision: number,
) {
  invalidateIssueOwnerProjectionsWhere(
    qc,
    wsId,
    issueId,
    (issue) =>
      issue !== undefined &&
      (issue.revision === undefined || issue.revision < revision),
  );
}

/** Fallback when an owner change arrives without its revision (the 204
 * comment delete response, or an older server's comment event). Mirrors
 * web's `invalidateIssueOwnerProjections`: only loaded projections that
 * contain the issue are refetched. */
export function invalidateIssueOwnerProjections(
  qc: QueryClient,
  wsId: string,
  issueId: string,
) {
  invalidateIssueOwnerProjectionsWhere(
    qc,
    wsId,
    issueId,
    (issue) => issue !== undefined,
  );
}

export function clearIssueDetail(
  qc: QueryClient,
  wsId: string,
  issueId: string,
) {
  qc.removeQueries({ queryKey: issueKeys.detail(wsId, issueId) });
  qc.removeQueries({ queryKey: issueKeys.timeline(wsId, issueId) });
}

/** A lifecycle event must not reuse a first load that captured the old status. */
export function refreshIssueTasks(qc: QueryClient, wsId: string | null, issueId: string) {
  return Promise.all([
    issueKeys.activeTasks(wsId, issueId),
    issueKeys.tasks(wsId, issueId),
  ].map((queryKey) => refreshQuery(qc, queryKey)));
}

export function invalidateIssueAfterReconnect(
  qc: QueryClient,
  wsId: string,
  issueId: string,
) {
  void refreshQuery(qc, issueKeys.detail(wsId, issueId));
  void refreshQuery(qc, issueKeys.timeline(wsId, issueId));
  void refreshQuery(qc, issueKeys.attachments(wsId, issueId));
  void refreshIssueTasks(qc, wsId, issueId);
}

// Issue timeline (flat TimelineEntry[], ASC oldest-first)

export function appendTimelineEntry(
  qc: QueryClient,
  wsId: string,
  issueId: string,
  entry: TimelineEntry,
) {
  qc.setQueryData<TimelineEntry[]>(
    issueKeys.timeline(wsId, issueId),
    (old) => {
      if (!old) return old;
      // Skip if the entry is already present — backend can re-emit on
      // reconnect or two clients can echo the same comment.
      if (old.some((e) => e.id === entry.id && e.type === entry.type)) {
        return old;
      }
      const next = [...old, entry];
      next.sort((a, b) => {
        if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
        return a.id < b.id ? -1 : 1;
      });
      return next;
    },
  );
}

export function patchTimelineEntry(
  qc: QueryClient,
  wsId: string,
  issueId: string,
  predicate: TimelinePredicate,
  mutate: TimelineMutate,
) {
  qc.setQueryData<TimelineEntry[]>(
    issueKeys.timeline(wsId, issueId),
    (old) => (old ? old.map((e) => (predicate(e) ? mutate(e) : e)) : old),
  );
}

export function replaceCommentTimelineEntry(
  qc: QueryClient,
  wsId: string,
  issueId: string,
  entry: TimelineEntry,
) {
  if (entry.revision === undefined) {
    qc.invalidateQueries({ queryKey: issueKeys.timeline(wsId, issueId) });
  }
  patchTimelineEntry(
    qc,
    wsId,
    issueId,
    (current) => current.type === "comment" && current.id === entry.id,
    (current) =>
      acceptsRevision(current.revision, entry.revision)
        ? {
            ...entry,
            actor_name: entry.actor_name ?? current.actor_name,
            actor_avatar_url:
              entry.actor_avatar_url ?? current.actor_avatar_url,
          }
        : current,
  );
  if (entry.question && entry.revision !== undefined) {
    const accepted = qc.getQueryData<TimelineEntry[]>(issueKeys.timeline(wsId, issueId))
      ?.find(row => row.type === "comment" && row.id === entry.id);
    if (accepted?.revision !== entry.revision) return;
    const scope = questionScope(wsId, issueId, entry.id);
    if (useQuestionDrafts.getState().cards[scope]?.checking === "verifying") {
      // A comment event alone may omit the winning reply. Read both rows.
      void refreshQuery(qc, issueKeys.timeline(wsId, issueId));
    } else {
      reconcileQuestion(wsId, issueId, accepted);
    }
  }
}

export function advanceCommentRevision(
  qc: QueryClient,
  wsId: string,
  issueId: string,
  commentId: string,
  revision: number | undefined,
) {
  if (revision === undefined) return;
  patchTimelineEntry(
    qc,
    wsId,
    issueId,
    (entry) => entry.type === "comment" && entry.id === commentId,
    (entry) => entry.revision === undefined || revision > entry.revision
      ? { ...entry, revision }
      : entry,
  );
}

export function removeTimelineEntry(
  qc: QueryClient,
  wsId: string,
  issueId: string,
  predicate: TimelinePredicate,
) {
  qc.setQueryData<TimelineEntry[]>(
    issueKeys.timeline(wsId, issueId),
    (old) => (old ? old.filter((e) => !predicate(e)) : old),
  );
}

/**
 * Remove a deleted comment and every cached descendant reply (reply-to-reply
 * chains included). Mirrors web's `comment:deleted` handler in
 * `packages/views/issues/hooks/use-issue-timeline.ts`. The server never
 * removes a comment that still has replies — it tombstones it and sends
 * comment:updated (#8296) — so a cached descendant of a removed comment is
 * stale: older servers cascaded the delete to every reply.
 *
 * Without the sweep, removing only the root entry would leave the replies as
 * "orphans" — `buildTimelineRows` then promotes them to top-level rows
 * (its orphan-rescue branch), so the user would see ghost replies after a
 * thread delete on another client. Same-N rule violation.
 *
 * BFS rather than recursive Set-union: cheaper for arbitrary depth chains
 * and avoids recursion-depth concerns on large threads.
 */
export function removeCommentCascade(
  qc: QueryClient,
  wsId: string,
  issueId: string,
  commentId: string,
) {
  qc.setQueryData<TimelineEntry[]>(
    issueKeys.timeline(wsId, issueId),
    (old) => {
      if (!old) return old;
      const removed = new Set<string>([commentId]);
      // Iterate to fixed point — a single forward pass catches direct
      // children; later passes catch reply-to-reply chains. Bounded by
      // the timeline length, so worst case O(N²) on a degenerate chain
      // but N is p99 30 and chains are typically depth 1-2.
      let changed = true;
      while (changed) {
        changed = false;
        for (const e of old) {
          if (
            e.type === "comment" &&
            e.parent_id &&
            removed.has(e.parent_id) &&
            !removed.has(e.id)
          ) {
            removed.add(e.id);
            changed = true;
          }
        }
      }
      return old.filter(
        (e) => !(e.type === "comment" && removed.has(e.id)),
      );
    },
  );
}

// My Issues list (flat Issue[] across many keys)

export function patchMyIssuesList(
  qc: QueryClient,
  wsId: string,
  partial: Partial<Issue> & { id: string },
) {
  if (partial.revision === undefined) {
    qc.invalidateQueries({ queryKey: issueKeys.myAll(wsId) });
  }
  // myList is keyed by (wsId, scope, filter); we don't know which entries
  // the issue belongs to, so update every cached one. Any not-yet-loaded
  // list will fetch fresh on mount.
  qc.setQueriesData<Issue[]>({ queryKey: issueKeys.myAll(wsId) }, (old) =>
    old ? old.map((i) =>
      i.id === partial.id && acceptsRevision(i.revision, partial.revision)
        ? { ...i, ...partial }
        : i,
    ) : old,
  );
  reconcileIssueFullSnapshotRevision(qc, wsId, partial.id, partial.revision);
}

export function removeFromMyIssuesList(
  qc: QueryClient,
  wsId: string,
  issueId: string,
) {
  qc.setQueriesData<Issue[]>({ queryKey: issueKeys.myAll(wsId) }, (old) =>
    old ? old.filter((i) => i.id !== issueId) : old,
  );
}

// Workspace Issues list (flat Issue[] under list(wsId))

export function patchIssuesList(
  qc: QueryClient,
  wsId: string,
  partial: Partial<Issue> & { id: string },
) {
  if (partial.revision === undefined) {
    qc.invalidateQueries({ queryKey: issueKeys.list(wsId) });
  }
  qc.setQueryData<Issue[]>(issueKeys.list(wsId), (old) =>
    old ? old.map((i) =>
      i.id === partial.id && acceptsRevision(i.revision, partial.revision)
        ? { ...i, ...partial }
        : i,
    ) : old,
  );
  reconcileIssueFullSnapshotRevision(qc, wsId, partial.id, partial.revision);
}

export function applyIssueCreated(
  qc: QueryClient,
  wsId: string,
  issue: Issue,
) {
  qc.setQueryData<Issue[]>(issueKeys.list(wsId), (old) => {
    if (!old) return old;
    if (old.some((i) => i.id === issue.id)) return old;
    return [issue, ...old];
  });
  if (issue.project_id) {
    void qc.invalidateQueries({ queryKey: issueKeys.projectList(wsId, issue.project_id), exact: true });
  }
}

export function removeFromIssuesList(
  qc: QueryClient,
  wsId: string,
  issueId: string,
) {
  qc.setQueryData<Issue[]>(issueKeys.list(wsId), (old) =>
    old ? old.filter((i) => i.id !== issueId) : old,
  );
}

// Reactions

export function addCommentReaction(
  qc: QueryClient,
  wsId: string,
  issueId: string,
  commentId: string,
  reaction: Reaction,
  commentRevision?: number,
) {
  if (commentRevision === undefined) {
    qc.invalidateQueries({ queryKey: issueKeys.timeline(wsId, issueId) });
  }
  patchTimelineEntry(
    qc,
    wsId,
    issueId,
    (e) => e.type === "comment" && e.id === commentId,
    (e) => acceptsRevision(e.revision, commentRevision) ? ({
      ...e,
      revision: commentRevision ?? e.revision,
      reactions: [...(e.reactions ?? []).filter((r) => r.id !== reaction.id), reaction],
    }) : e,
  );
}

export function removeCommentReaction(
  qc: QueryClient,
  wsId: string,
  issueId: string,
  commentId: string,
  emoji: string,
  actorId: string,
  commentRevision?: number,
) {
  if (commentRevision === undefined) {
    qc.invalidateQueries({ queryKey: issueKeys.timeline(wsId, issueId) });
  }
  patchTimelineEntry(
    qc,
    wsId,
    issueId,
    (e) => e.type === "comment" && e.id === commentId,
    (e) => acceptsRevision(e.revision, commentRevision) ? ({
      ...e,
      revision: commentRevision ?? e.revision,
      reactions: (e.reactions ?? []).filter(
        (r) => !(r.emoji === emoji && r.actor_id === actorId),
      ),
    }) : e,
  );
}

export function addIssueReaction(
  qc: QueryClient,
  wsId: string,
  issueId: string,
  reaction: IssueReaction,
  issueRevision?: number,
) {
  if (
    isOlderThanRecordedAuxiliaryProjection(
      qc,
      wsId,
      issueId,
      issueRevision,
      "issue_reactions",
    )
  ) {
    return;
  }
  if (issueRevision === undefined) {
    qc.invalidateQueries({ queryKey: issueKeys.detail(wsId, issueId) });
  }
  qc.setQueryData<Issue>(issueKeys.detail(wsId, issueId), (old) => {
    if (!old) return old;
    if (!acceptsRevision(old.revision, issueRevision)) return old;
    const existing = old.reactions ?? [];
    if (existing.some((r) => r.id === reaction.id)) {
      return old;
    }
    return { ...old, reactions: [...existing, reaction] };
  });
  onIssueAuxiliaryRevision(
    qc,
    wsId,
    issueId,
    issueRevision,
    "issue_reactions",
  );
}

export function removeIssueReaction(
  qc: QueryClient,
  wsId: string,
  issueId: string,
  emoji: string,
  actorId: string,
  issueRevision?: number,
) {
  if (
    isOlderThanRecordedAuxiliaryProjection(
      qc,
      wsId,
      issueId,
      issueRevision,
      "issue_reactions",
    )
  ) {
    return;
  }
  if (issueRevision === undefined) {
    qc.invalidateQueries({ queryKey: issueKeys.detail(wsId, issueId) });
  }
  qc.setQueryData<Issue>(issueKeys.detail(wsId, issueId), (old) =>
    old && acceptsRevision(old.revision, issueRevision)
      ? {
          ...old,
          reactions: (old.reactions ?? []).filter(
            (r) => !(r.emoji === emoji && r.actor_id === actorId),
          ),
        }
      : old,
  );
  onIssueAuxiliaryRevision(
    qc,
    wsId,
    issueId,
    issueRevision,
    "issue_reactions",
  );
}

// Labels

export function patchIssueLabels(
  qc: QueryClient,
  wsId: string,
  issueId: string,
  labels: Label[],
  issueRevision?: number,
) {
  if (
    isOlderThanRecordedAuxiliaryProjection(
      qc,
      wsId,
      issueId,
      issueRevision,
      "labels",
    )
  ) {
    return;
  }
  patchGroupedIssueLabels(qc, wsId, issueId, labels, issueRevision);
  const applyLabels = (issue: Issue) =>
    issue.id === issueId && acceptsRevision(issue.revision, issueRevision)
      ? { ...issue, labels }
      : issue;
  const key = issueKeys.detail(wsId, issueId);
  const detail = qc.getQueryCache().get<Issue>(hashKey(key));
  const invalidated = detail?.state.isInvalidated;
  qc.setQueryData<Issue>(key, (old) => old && applyLabels(old));
  // A labels-only patch cannot satisfy a pending detail refresh.
  if (invalidated) detail.invalidate();
  qc.setQueriesData<Issue[]>({ queryKey: issueKeys.myAll(wsId) }, (old) =>
    old?.map(applyLabels),
  );
  qc.setQueryData<Issue[]>(issueKeys.list(wsId), (old) =>
    old?.map(applyLabels),
  );
  onIssueAuxiliaryRevision(qc, wsId, issueId, issueRevision, "labels");
}

// Helpers — payload normalization

/**
 * Convert a Comment WS payload into a TimelineEntry. The two types share
 * most fields but use different actor-key names (Comment uses
 * `author_type/author_id`; TimelineEntry uses `actor_type/actor_id`).
 */
export function commentToTimelineEntry(comment: Comment): TimelineEntry {
  return {
    type: "comment",
    id: comment.id,
    ...questionFields(comment),
    actor_type: comment.author_type,
    actor_id: comment.author_id,
    created_at: comment.created_at,
    content: comment.content,
    parent_id: comment.parent_id,
    updated_at: comment.updated_at,
    comment_type: comment.type,
    reactions: comment.reactions,
    attachments: comment.attachments,
    // Carry resolve state through. Web's commentToTimelineEntry includes
    // these (`packages/views/issues/hooks/use-issue-timeline.ts:42-58`); the
    // earlier mobile copy dropped them, so a `comment:updated` event on a
    // resolved comment would silently strip the resolved flag from the
    // cache and the UI would un-dim.
    resolved_at: comment.resolved_at,
    resolved_by_type: comment.resolved_by_type,
    resolved_by_id: comment.resolved_by_id,
    source_task_id: comment.source_task_id,
    supplements: comment.supplements,
    supplement_task_id: comment.supplement_task_id,
    supplement_status: comment.supplement_status,
    supplement_failure_reason: comment.supplement_failure_reason,
    supplement_delivered_at: comment.supplement_delivered_at,
    revision: comment.revision,
    // A delete tombstones a comment that has replies and announces it as
    // comment:updated; dropping this would render it as an empty comment.
    deleted_at: comment.deleted_at,
  };
}
