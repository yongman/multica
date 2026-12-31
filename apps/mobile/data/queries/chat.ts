/**
 * Chat query keys + queryOptions factories.
 *
 * Keys:
 *   - sessions(wsId)        → ChatSession[] for the workspace dropdown / sheet
 *   - messages(sessionId)   → ChatMessage[] for the active session
 *   - pendingTask(sessionId)→ ChatPendingTask, populated when an agent task is
 *                             in flight; refreshed on terminal task events
 *
 * Same shape as web's `chatKeys` in packages/core/chat/queries.ts (mobile
 * owns its own copy per the "mirror, don't import" rule in apps/mobile/CLAUDE.md).
 *
 * Base caches use `staleTime: Infinity` and WS updates. The run detail
 * overrides freshness to backfill whenever its selected task becomes active.
 * Reconnect invalidates are scoped to each owning realtime hook.
 */
import { infiniteQueryOptions, queryOptions, type QueryClient } from "@tanstack/react-query";
import type { ChatPendingTask, ChatSession, TaskMessagePayload } from "@multica/core/types";
import { useChatDraftsStore, type ProjectSendIntent } from "@/data/stores/chat-drafts-store";
import type { ChatCursor } from "@/data/schemas";
import { projectChatScope, type ProjectChatBinding } from "@/lib/project-chat";
import { api } from "@/data/api";

export async function sendProjectMessage(
  binding: ProjectChatBinding,
  intent: ProjectSendIntent,
  task?: ChatPendingTask,
) {
  const scope = projectChatScope(binding);
  const store = useChatDraftsStore.getState();
  const submission = store.prepareSubmission(scope, intent, task);
  const response = await api.sendChatMessage(binding.sessionId, submission.content, submission);
  store.acceptSubmission(scope, submission.submissionId);
  return response;
}

export const chatKeys = {
  all: (wsId: string | null) => ["chat", wsId] as const,
  sessions: (wsId: string | null) =>
    [...chatKeys.all(wsId), "sessions"] as const,
  projectSession: (scope: string) => ["chat", "project-session", scope] as const,
  projectHistory: (scope: string) => ["chat", "project-history", scope] as const,
  messages: (sessionId: string) => ["chat", "messages", sessionId] as const,
  pendingTask: (sessionId: string) =>
    ["chat", "pending-task", sessionId] as const,
  /** Per-task live execution timeline (thinking / tool_use / tool_result /
   *  text / error rows). Cache is workspace-agnostic — keyed only on
   *  `taskId` — matching web's `chatKeys.taskMessages` shape so future
   *  cross-feature consumers (issue agent cards) can share the cache.
   *  `task:message` WS events append rows in place; once the task
   *  completes the cache stays warm so the persisted assistant message
   *  can render the same trace without refetching. */
  taskMessages: (taskId: string) => ["task-messages", taskId] as const,
};

// UUID gate mirrors `packages/core/chat/queries.ts`: optimistic task ids
// (`optimistic-…`) are not real backend rows, so the query must be
// disabled until we have a server-issued UUID. Returning the cache for
// an optimistic id would 404 the API.
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isTaskMessageTaskId(
  taskId: string | null | undefined,
): taskId is string {
  return typeof taskId === "string" && UUID_PATTERN.test(taskId);
}

export const chatSessionsOptions = (wsId: string | null) =>
  queryOptions({
    queryKey: chatKeys.sessions(wsId),
    queryFn: ({ signal }) => api.listChatSessions({ signal, workspaceId: wsId ?? undefined }),
    enabled: !!wsId,
    staleTime: Infinity,
  });

export function canResumeIssueChat(session: ChatSession, wsId: string | null, userId?: string) {
  return !!session.id && !!session.agent_id && session.workspace_id === wsId &&
    session.creator_id === userId && !session.is_project_main && session.status !== "archived";
}

export const chatMessagesOptions = (sessionId: string | null, workspaceId?: string) =>
  queryOptions({
    queryKey: chatKeys.messages(sessionId ?? ""),
    queryFn: ({ signal }) => api.listChatMessages(sessionId!, { signal, workspaceId }),
    enabled: !!sessionId,
    staleTime: Infinity,
  });

export const pendingChatTaskOptions = (sessionId: string | null, workspaceId?: string) =>
  queryOptions({
    queryKey: chatKeys.pendingTask(sessionId ?? ""),
    queryFn: ({ signal }) => api.getPendingChatTask(sessionId!, { signal, workspaceId }),
    enabled: !!sessionId,
    staleTime: Infinity,
  });

// A lost receipt can outlive the screen. Check both endpoints even without
// an observer, and leave failures on their queries for the retry button.
export async function refreshChatAfterLostReceipt(
  qc: QueryClient,
  sessionId: string,
  workspaceId: string,
  ownsDraft: () => boolean,
) {
  const messages = chatMessagesOptions(sessionId, workspaceId);
  const pending = pendingChatTaskOptions(sessionId, workspaceId);
  // A read started before the send committed can still return an empty chat.
  await Promise.all([messages, pending].map(({ queryKey }) =>
    qc.cancelQueries({ queryKey, exact: true }, { revert: false, silent: true }),
  ));
  if (!ownsDraft()) return;
  const options = { staleTime: 0, retry: false, networkMode: "always" } as const;
  await Promise.allSettled([
    qc.fetchQuery({ ...messages, ...options }),
    qc.fetchQuery({ ...pending, ...options }),
  ]);
}

export const taskMessagesOptions = (taskId: string | null | undefined) =>
  queryOptions({
    queryKey: chatKeys.taskMessages(taskId ?? ""),
    queryFn: ({ signal }) => api.listTaskMessages(taskId!, { signal }),
    enabled: isTaskMessageTaskId(taskId),
    staleTime: Infinity,
    // A backfill can snapshot before a live frame is persisted. Keep both
    // sets of seqs so its later response cannot erase the realtime tail.
    structuralSharing: (previous, incoming) => {
      const existing = previous as TaskMessagePayload[] | undefined;
      const bySeq = new Map(
        (existing ?? []).map((m) => [m.seq, m]),
      );
      let changed = !existing;
      for (const message of incoming as TaskMessagePayload[]) {
        if (bySeq.get(message.seq) !== message) changed = true;
        bySeq.set(message.seq, message);
      }
      if (!changed) return existing!;
      return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    },
  });

export const runTranscriptMessagesOptions = (taskId: string | null | undefined) =>
  queryOptions({
    ...taskMessagesOptions(taskId),
    // A cached cancelled run may predate the final flush. Also backfill when
    // the initial issue/task lookup resolves after this observer mounted.
    staleTime: 0,
  });

export const projectSessionOptions = (binding: ProjectChatBinding) =>
  queryOptions({
    queryKey: chatKeys.projectSession(projectChatScope(binding)),
    queryFn: ({ signal }) => api.getChatSession(binding.sessionId, signal),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });

// Keep paged project history separate from the Chat tab's flat message cache.
export const projectHistoryOptions = (binding: ProjectChatBinding) =>
  infiniteQueryOptions({
    queryKey: chatKeys.projectHistory(projectChatScope(binding)),
    initialPageParam: null as ChatCursor | null,
    queryFn: ({ pageParam, signal }) => api.listProjectChatPage(binding.sessionId, pageParam, signal),
    getNextPageParam: (page) => page.has_more ? page.next_cursor : undefined,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
