/**
 * Direct conversation shared by the Chat tab and Android issue chats.
 *
 * Layout:
 *   View ─ Header(center: ChatTitleButton, right: ChatSessionActions)
 *        ─ (NoAgentBanner?)
 *        ─ KeyboardAvoidingView ─ ChatMessageList (includes live status
 *                                                  + timeline in its
 *                                                  ListFooterComponent)
 *                                ─ OfflineBanner
 *                                ─ ChatComposer
 *
 * Session switching, agent selection, and session deletion all happen
 * inside this screen via Modal sheets — there is no `/chat/[id]` sub-route.
 *
 * State (all local, none in Zustand):
 *   - activeSessionId   — which session is being viewed (null = new chat blank)
 *   - selectedAgentId   — overrides currentSession.agent_id when set (used
 *                         when starting a new chat with a freshly-picked agent)
 *   - sessionSheetOpen  — bottom modal visibility
 *   - agentPickerOpen   — bottom modal visibility
 *
 * Side effects:
 *   - useChatSessionRealtime(activeSessionId) for per-record WS events
 *   - auto markRead when entering a session with has_unread
 *   - ensureSession dedupe ref for concurrent first-message sends
 *
 * Optimistic send burst mirrors web's chat-window.tsx send sequence
 * (packages/views/chat/components/chat-window.tsx ~262-345):
 *   seed messages → seed pendingTask → flip activeSessionId → POST →
 *   patch pendingTask with server task_id + created_at.
 *
 * During a reply on a queue-capable server, Send asks to add the message to
 * that reply (`steer`) and the composer's Queue action keeps it for the next
 * turn. The server decides whether steering applies; an accepted steer keeps
 * the running head instead of seeding a new turn.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Platform,
  View,
} from "react-native";
import { KeyboardAvoidingView } from "@/components/ui/keyboard-avoiding-view";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Stack, router, useFocusEffect, useIsFocused } from "expo-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  Agent,
  ChatMessage,
  ChatPendingTask,
  ChatQuickAction,
} from "@multica/core/types";
import {
  enqueuePendingChatTask,
  hideQueuedChatMessages,
  removePendingChatTask,
} from "@multica/core/chat/pending";
import { refetchChatSessionsAfterCommit } from "@multica/core/chat/session-list";
import { canAssignAgentToIssue } from "@multica/core/permissions/rules";
import { api, ApiError } from "@/data/api";
import { assertCurrentSession, currentSessionEpoch, sessionEpochChanged } from "@/data/session-epoch";
import { useAuthStore } from "@/data/auth-store";
import { useWorkspaceStore } from "@/data/workspace-store";
import { agentListOptions } from "@/data/queries/agents";
import { memberListOptions } from "@/data/queries/members";
import {
  chatKeys,
  chatMessagesOptions,
  chatSessionsOptions,
  pendingChatTaskOptions,
  refreshChatAfterLostReceipt,
  taskMessagesOptions,
} from "@/data/queries/chat";
import {
  useCreateChatSession,
  useDeleteChatSession,
  useMarkChatSessionRead,
} from "@/data/mutations/chat";
import { useChatDraftsStore, type ChatIssue } from "@/data/stores/chat-drafts-store";
import { mentionsFor, useMentionDraftStore } from "@/data/stores/mention-draft-store";
import { useChatSessionPickerStore } from "@/data/stores/chat-session-picker-store";
import { useChatSessionRealtime } from "@/data/realtime/use-chat-session-realtime";
import {
  invalidatePendingTask,
  reconcileAcceptedChatSend,
} from "@/data/realtime/chat-ws-updaters";
import { useWorkspaceAgentAvailability } from "@/lib/workspace-agent-availability";
import { queuedChatMessages } from "@/lib/chat-queued-messages";
import { chatSessionDisplayTitle } from "@/lib/chat-session-title";
import { sendFailureMessage } from "@/lib/dispatch-reason";
import { useT } from "@/lib/i18n";
import { useAgentPresence } from "@/lib/use-agent-presence";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { serializeMentions } from "@/components/composer/message-composer";
import { Header } from "@/components/ui/header";
import { ChatTitleButton } from "@/components/chat/chat-title-button";
import { ChatSessionActions } from "@/components/chat/chat-session-actions";
import { useChatLayout } from "@/lib/use-chat-layout";
import { ChatMessageList } from "@/components/chat/chat-message-list";
import { ChatComposer } from "@/components/chat/chat-composer";
import { AgentPickerSheet } from "@/components/chat/agent-picker-sheet";
import { NoAgentBanner } from "@/components/chat/no-agent-banner";
import { OfflineBanner } from "@/components/chat/offline-banner";
import { RuntimeRequiredBanner } from "@/components/chat/runtime-required-banner";
import { useChatSelectStore } from "@/data/chat-select-store";
import { isAgentRuntimeBound } from "@/lib/is-agent-runtime-bound";

function withIssueReference(content: string, issue: ChatIssue) {
  const reference = serializeMentions([{ type: "issue", id: issue.id, name: issue.identifier }]);
  return content.startsWith(reference) ? content : `${reference}\n\n${content}`;
}

export function DirectChat({ issue, issueSessionId, headerHeight, tabBarHeight }: {
  issue?: ChatIssue;
  issueSessionId?: string;
  headerHeight?: number;
  tabBarHeight?: number;
}) {
  const insets = useSafeAreaInsets();
  const adaptive = !!issue || Platform.OS === "android";
  const qc = useQueryClient();
  const { t } = useT("chat");
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const wsSlug = useWorkspaceStore((s) => s.currentWorkspaceSlug);
  const userId = useAuthStore((s) => s.user?.id);

  const [localSessionId, setActiveSessionId] = useState<string | null>(null);
  const activeSessionId = issueSessionId ?? localSessionId;
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [agentPickerOpen, setAgentPickerOpen] = useState(false);

  // Bridge to the chat-sessions formSheet route. Mirror local
  // activeSessionId into the store so the picker can render the current
  // selection's check mark; consume the picker's one-shot select request
  // via useEffect.
  const setStoreActiveSessionId = useChatSessionPickerStore(
    (s) => s.setActiveSessionId,
  );
  const selectRequest = useChatSessionPickerStore((s) => issue ? null : s.selectRequest);
  const consumeSelect = useChatSessionPickerStore((s) => s.consumeSelect);
  useEffect(() => {
    if (!issue) setStoreActiveSessionId(activeSessionId);
  }, [activeSessionId, setStoreActiveSessionId, issue]);

  // ── Server state ───────────────────────────────────────────────────────
  const { data: sessions = [] } = useQuery(chatSessionsOptions(wsId));
  const agentQuery = useQuery(agentListOptions(wsId));
  const memberQuery = useQuery(memberListOptions(wsId));
  const { data: agents = [] } = agentQuery;
  const { data: members = [] } = memberQuery;

  // ── Auto-hydrate active session on first Chat tab entry ────────────────
  // Mobile-only deviation from web: web's chat-window opens to an empty
  // state when no `activeSessionId` is persisted; on a phone, picking
  // a session is 4 taps, so jump straight to the most recent session.
  // Hydration is one-shot per workspace.
  const [hydratedWs, setHydratedWs] = useState<string | null>(null);
  if (!issue && wsId && hydratedWs !== wsId) {
    setHydratedWs(wsId);
    setActiveSessionId(sessions[0]?.id ?? null);
    setSelectedAgentId(null);
  }
  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId],
  );
  // An unread reply can arrive while the opening POST is still in flight.
  // In that case a local placeholder must not suppress the history backfill.
  const keepOptimistic = !activeSession?.has_unread;
  const transcript = useQuery({
    ...chatMessagesOptions(activeSessionId, wsId ?? undefined),
    staleTime: (query) => keepOptimistic && query.state.data?.at(-1)?.id.startsWith("optimistic-") ? Infinity : 0,
  });
  const pending = useQuery({
    ...pendingChatTaskOptions(activeSessionId, wsId ?? undefined),
    staleTime: (query) => keepOptimistic && query.state.data?.task_id?.startsWith("optimistic-") ? Infinity : 0,
  });
  const { data: messages = [], isLoading: messagesLoading } = transcript;
  const { data: pendingTask } = pending;
  const visibleMessages = hideQueuedChatMessages(messages, pendingTask);
  const queuedMessages = queuedChatMessages(pendingTask, messages);
  // Live execution trace for the in-flight task. `task:message` WS events
  // append rows to this same cache key via `appendTaskMessage`, so the
  // list/pill stay in sync without a polling fetch. `enabled` is gated by
  // `isTaskMessageTaskId` inside taskMessagesOptions — optimistic ids
  // never hit the network.
  const { data: liveTaskMessages = [] } = useQuery(
    taskMessagesOptions(pendingTask?.task_id),
  );

  // ── Derived ────────────────────────────────────────────────────────────
  const memberRole = useMemo(
    () => members.find((m) => m.user_id === userId)?.role ?? null,
    [members, userId],
  );

  // The picker must list only agents this user can actually TRIGGER — sending
  // a message enqueues a run, so it clears the server's invoke gate
  // (`canInvokeAgent`), which has no admin bypass. Shared rule, not a mobile
  // copy: a local mirror drifted from it and let admins pick a teammate's
  // personal agent only to be 403'd on send (MUL-6380 / GH #7180).
  const availableAgents = useMemo(
    () =>
      agents.filter(
        (a) =>
          !a.archived_at &&
          canAssignAgentToIssue(a, { userId: userId ?? null, role: memberRole })
            .allowed,
      ),
    [agents, userId, memberRole],
  );

  // Pin the recipient before editing so a directory refresh cannot silently
  // redirect the first message to a different agent.
  if (issue && !activeSessionId && memberRole && !selectedAgentId) {
    const first = availableAgents.find(isAgentRuntimeBound);
    if (first) {
      setSelectedAgentId(first.id);
      setAgentPickerOpen(availableAgents.length > 1);
    }
  }

  // Active agent: explicit selection wins; otherwise inherit from the
  // active session; otherwise pick the first available agent.
  const currentAgent: Agent | null = useMemo(() => {
    if (selectedAgentId) {
      return availableAgents.find((a) => a.id === selectedAgentId) ?? null;
    }
    if (activeSession) {
      return agents.find((a) => a.id === activeSession.agent_id) ?? null;
    }
    return issue ? null : availableAgents[0] ?? null;
  }, [selectedAgentId, availableAgents, activeSession, agents, issue]);

  // A session outlives the permission that created it: the agent can be flipped
  // to personal, change owner, or drop this member from its allow-list, and the
  // server then refuses every send with `invocation_not_allowed` while still
  // serving the transcript (MUL-4525 — read uses the view gate, send re-runs the
  // invoke gate). `currentAgent` deliberately resolves an open session's agent
  // from the FULL list so the header stays honest, which means the picker filter
  // above cannot cover this case — judge the bound agent too (MUL-6380).
  const accessRevoked =
    currentAgent !== null &&
    !canAssignAgentToIssue(currentAgent, {
      userId: userId ?? null,
      role: memberRole,
    }).allowed;

  const availability = useWorkspaceAgentAvailability();
  const presenceDetail = useAgentPresence(wsId, currentAgent?.id);
  const presenceAvailability =
    presenceDetail === "loading" ? undefined : presenceDetail.availability;
  const isArchived = activeSession?.status === "archived";
  const runtimeBound =
    currentAgent !== null && isAgentRuntimeBound(currentAgent);

  // ── Drafts ─────────────────────────────────────────────────────────────
  // The tab and multiple issue screens may all have unsent text for one agent.
  const screenId = useId();
  const issueOwner = issue ? `issue:${issue.workspace_id}:${issue.id}:${screenId}` : null;
  const draftOwner = activeSessionId ?? issueOwner ?? `new:${wsId}:${currentAgent?.id}`;
  const { layout, contentRef, measureContent, hideHeader, keyboardStyle, measureHeader } =
    useChatLayout(draftOwner, headerHeight, tabBarHeight);
  useLayoutEffect(() => () => {
    if (issueOwner) useChatDraftsStore.getState().discardDirectDrafts(issueOwner);
  }, [issueOwner]);
  const draftKey = useChatDraftsStore((s) =>
    s.directScopes[draftOwner] ?? activeSessionId ?? issueOwner ?? s.nextNewScope,
  );
  const visibleDraft = useRef(draftKey);
  useLayoutEffect(() => {
    visibleDraft.current = draftKey;
    if (activeSessionId || currentAgent?.id) {
      useChatDraftsStore.getState().openDirectDraft(draftOwner, draftKey);
    }
  }, [activeSessionId, currentAgent?.id, draftOwner, draftKey]);
  const draft = useChatDraftsStore((s) => s.drafts[draftKey] ?? "");
  const setDraft = useChatDraftsStore((s) => s.setDraft);
  const pendingIssue = useChatDraftsStore((s) =>
    activeSessionId ? s.pendingIssues[activeSessionId] : undefined,
  );
  // Seed the existing draft once per visit. The composer owns removal,
  // serialization and rollback, including for a promoted new-chat draft.
  const seeded = useRef(false);
  useLayoutEffect(() => {
    if (!issueSessionId || !issue || seeded.current || !memberRole || memberRole === "guest") return;
    seeded.current = true;
    const store = useMentionDraftStore.getState();
    if (pendingIssue?.id === issue.id || mentionsFor(store, draftKey).some(
      (chip) => chip.type === "issue" && chip.id === issue.id,
    )) return;
    store.toggle({ type: "issue", id: issue.id, name: issue.identifier }, draftKey);
  }, [issueSessionId, issue, memberRole, draftKey, pendingIssue]);
  const checkingOpening = !!pendingIssue && (transcript.isFetching || pending.isFetching);
  const sending = checkingOpening || !!pendingTask?.task_id;
  useEffect(() => {
    // A lost POST response can leave the draft pending even though the
    // server already has the first message. A local bubble isn't proof.
    if (!activeSessionId || !pendingIssue || pendingIssue.workspace_id !== wsId) return;
    const opening = messages.find((message) => message.chat_session_id === activeSessionId &&
      message.role === "user" && !message.id.startsWith("optimistic-"));
    if (opening) useChatDraftsStore.getState().clearPendingIssue(activeSessionId, opening.content);
  }, [activeSessionId, pendingIssue, messages, wsId]);

  // ── Realtime ───────────────────────────────────────────────────────────
  useChatSessionRealtime(activeSessionId, () => {
    setActiveSessionId(null);
  });

  // Exit text-selection mode whenever the chat tab loses focus. Expo
  // Router bottom tabs stay mounted across tab switches, so a plain
  // useEffect cleanup wouldn't fire — useFocusEffect is the navigation-
  // aware equivalent.
  useFocusEffect(
    useCallback(() => () => useChatSelectStore.getState().clear(), []),
  );

  // ── Auto markRead while viewing a session with unread state ──────────
  const isFocused = useIsFocused();
  const markRead = useMarkChatSessionRead();
  const detailsReady = transcript.isFetchedAfterMount && transcript.isSuccess &&
    transcript.fetchStatus === "idle" && pending.isSuccess && pending.fetchStatus === "idle";
  useEffect(() => {
    if (!isFocused || !activeSessionId || !activeSession?.has_unread || !detailsReady) return;
    if (markRead.isPending && markRead.variables === activeSessionId) return;
    if (!messages.some((message) => message.role === "assistant")) return;
    markRead.mutate(activeSessionId);
  }, [isFocused, activeSessionId, activeSession?.has_unread, detailsReady, messages, markRead]);

  // ── Mutations ──────────────────────────────────────────────────────────
  const { mutateAsync: createSession, isPending: creating } = useCreateChatSession(!!issue);
  const deleteSession = useDeleteChatSession();

  // ── Send burst ─────────────────────────────────────────────────────────
  const creatingSessions = useRef(new Map<string, Promise<string>>());

  const ensureSession = useCallback(
    async (): Promise<string | null> => {
      if (activeSessionId) return activeSessionId;
      if (!currentAgent) return null;
      const pending = creatingSessions.current.get(draftKey);
      if (pending) return pending;

      const promise = (async () => {
        try {
          // Ordinary chats keep the server-derived title.
          const session = await createSession({
            agent_id: currentAgent.id,
            ...(issue && { title: issue.identifier, workspaceId: issue.workspace_id }),
          });
          if (issue && (!session.id || session.workspace_id !== issue.workspace_id ||
            session.agent_id !== currentAgent.id || session.creator_id !== userId || session.is_project_main)) {
            throw new Error("Unexpected issue chat session");
          }
          return session.id;
        } finally {
          creatingSessions.current.delete(draftKey);
        }
      })();
      creatingSessions.current.set(draftKey, promise);
      return promise;
    },
    [activeSessionId, currentAgent, createSession, draftKey, issue, userId],
  );

  const handleSend = useCallback(
    async (
      content: string,
      attachmentIds: string[] = [],
      options: { queue?: boolean } = {},
    ) => {
      if (!currentAgent) return;
      if (issue && useWorkspaceStore.getState().currentWorkspaceId !== issue.workspace_id) return;
      const epoch = currentSessionEpoch();
      // Invoke permission was revoked while this session was open — the server
      // would refuse before persisting anything. The composer is disabled in
      // this state; this is the belt-and-braces guard.
      if (accessRevoked) {
        Alert.alert(
          t("alerts.no_permission_title"),
          t("alerts.no_permission_message"),
        );
        return;
      }
      if (!runtimeBound) {
        Alert.alert(
          t("alerts.runtime_title"),
          t("alerts.runtime_message"),
        );
        return;
      }

      const isNewSession = !activeSessionId;
      let sessionId: string | null;
      try {
        sessionId = await ensureSession();
        assertCurrentSession(epoch);
      } catch (err) {
        if (sessionEpochChanged(epoch)) throw err;
        if (issue && useChatDraftsStore.getState().directScopes[draftOwner] !== draftKey) return;
        // Session create runs the same invoke gate as a send, so a permission
        // change refuses here too — and this is the only layer that sees the
        // reason code (MUL-6380).
        Alert.alert(t("alerts.not_sent"), sendFailureMessage(err, t));
        throw err;
      }
      if (!sessionId) return;
      // Bind even a late create to its validated session. Back still
      // cancels dispatch when the originating draft has been discarded.
      if (isNewSession && issue) useChatDraftsStore.getState().setPendingIssue(sessionId, issue);
      const store = useChatDraftsStore.getState();
      // A concurrent first send may already have promoted this draft.
      if (store.directScopes[draftOwner] !== draftKey && store.directScopes[sessionId] !== draftKey) return;

      const openingIssue = store.pendingIssues[sessionId];
      if (openingIssue) {
        if (openingIssue.workspace_id !== useWorkspaceStore.getState().currentWorkspaceId) return;
        content = withIssueReference(content, openingIssue);
      }
      const submission = openingIssue && store.prepareSubmission(sessionId, {
        content, attachmentIds, explicitQueue: options.queue === true,
      });
      const sentAt = new Date().toISOString();
      const optimistic: ChatMessage = {
        id: `optimistic-${Date.now()}`,
        chat_session_id: sessionId,
        role: "user",
        content,
        task_id: null,
        created_at: sentAt,
      };
      const optimisticTaskId = `optimistic-${optimistic.id}`;
      qc.setQueryData<ChatMessage[]>(chatKeys.messages(sessionId), (old) =>
        old ? [...old, optimistic] : [optimistic],
      );
      qc.setQueryData<ChatPendingTask>(
        chatKeys.pendingTask(sessionId),
        (old) =>
          enqueuePendingChatTask(
            old,
            {
              task_id: optimisticTaskId,
              status: "queued",
              created_at: sentAt,
              message_id: optimistic.id,
              content,
            },
            Boolean(old?.task_id),
          ),
      );
      if (isNewSession && store.directScopes[draftOwner] === draftKey) {
        store.promoteNewDraft(draftOwner, sessionId);
        if (visibleDraft.current === draftKey) setActiveSessionId(sessionId);
      }

      try {
        // Only a user retry sends another POST. Reuse the original receipt
        // key when the session, content, attachments and send mode match.
        const result = await api.sendChatMessage(sessionId, content, {
          attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
          queue: submission?.queue ?? options.queue,
          submissionId: submission?.submissionId,
          workspaceId: openingIssue?.workspace_id ?? issue?.workspace_id,
        });
        assertCurrentSession(epoch);
        if (openingIssue) store.clearPendingIssue(sessionId, content);
        // Replace the local bubble before reconciling pending state. When the
        // server says this is a follow-up, its real message id lets the shared
        // queue filter hide it immediately instead of waiting for the refetch.
        reconcileAcceptedChatSend(qc, {
          chat_session_id: sessionId,
          optimistic_message_id: optimistic.id,
          optimistic_task_id: optimisticTaskId,
          content,
          result,
        });
        // This send just committed the new session's server-derived title.
        if (isNewSession) {
          void refetchChatSessionsAfterCommit(qc, chatKeys.sessions(wsId));
        }
        return result;
      } catch (err) {
        if (sessionEpochChanged(epoch)) throw err;
        const ownsDraft = () =>
          !sessionEpochChanged(epoch) &&
          useWorkspaceStore.getState().currentWorkspaceId === wsId &&
          useChatDraftsStore.getState().directScopes[sessionId] === draftKey;
        const wasAccepted = () => qc.getQueryData<ChatMessage[]>(chatKeys.messages(sessionId))?.some(
          (message) => message.chat_session_id === sessionId && message.role === "user" &&
            !message.id.startsWith("optimistic-") && message.content === content,
        );
        if (openingIssue && ownsDraft() && wasAccepted()) {
          store.clearPendingIssue(sessionId, content);
          return;
        }
        qc.setQueryData<ChatMessage[]>(chatKeys.messages(sessionId), (old) =>
          old ? old.filter((m) => m.id !== optimistic.id) : old,
        );
        qc.setQueryData<ChatPendingTask>(
          chatKeys.pendingTask(sessionId),
          (old) => removePendingChatTask(old, optimisticTaskId),
        );
        if (openingIssue) {
          if (!ownsDraft()) return;
          const rejected = err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408;
          if (!rejected) {
            await refreshChatAfterLostReceipt(qc, sessionId, openingIssue.workspace_id, ownsDraft);
            assertCurrentSession(epoch);
            if (!ownsDraft()) return;
            if (wasAccepted()) {
              store.clearPendingIssue(sessionId, content);
              return;
            }
            // A failed lookup leaves the refresh action visible. Avoid
            // claiming the server rejected a submission we couldn't check.
            if (qc.getQueryState(chatKeys.messages(sessionId))?.status === "error") throw err;
          }
        }
        // The composer restores the draft on a thrown rejection but says nothing
        // about it, so a revoked-permission 403 used to read as a silent no-op
        // (MUL-6380). Name the cause here: only this layer sees the error body.
        Alert.alert(t("alerts.not_sent"), sendFailureMessage(err, t));
        throw err;
      }
    },
    [
      wsId,
      issue,
      activeSessionId,
      currentAgent,
      accessRevoked,
      runtimeBound,
      ensureSession,
      qc,
      t,
      draftOwner,
      draftKey,
    ],
  );

  // Composer and quick actions can submit before the pending UI commits.
  const issueSends = useRef(new Map<string, ReturnType<typeof handleSend>>());
  const submit = useCallback((...args: Parameters<typeof handleSend>) => {
    if (!(activeSessionId ? pendingIssue : issue)) return handleSend(...args);
    const inFlight = issueSends.current.get(draftKey);
    if (inFlight) return inFlight;
    const request = handleSend(...args).finally(() => { issueSends.current.delete(draftKey); });
    issueSends.current.set(draftKey, request);
    return request;
  }, [activeSessionId, draftKey, handleSend, issue, pendingIssue]);

  const handleQuickAction = useCallback(
    (action: ChatQuickAction) => submit(action.prompt),
    [submit],
  );

  // ── Cancel in-flight ───────────────────────────────────────────────────
  const handleStop = useCallback(() => {
    if (!pendingTask?.task_id || !activeSessionId) return;
    const epoch = currentSessionEpoch();
    if (pendingTask.status === "queued") return;
    const taskId = pendingTask.task_id;
    const sessionId = activeSessionId;
    qc.setQueryData<ChatPendingTask>(chatKeys.pendingTask(sessionId), (old) =>
      removePendingChatTask(old, taskId),
    );
    void api.cancelTaskById(taskId)
      .catch(() => {
        // Silent — task may have already terminated server-side.
      })
      .finally(() => {
        if (!sessionEpochChanged(epoch)) invalidatePendingTask(qc, sessionId);
      });
  }, [pendingTask, activeSessionId, qc]);

  // ── Header / sheet actions ─────────────────────────────────────────────
  const handleNewChat = useCallback(() => {
    if (availableAgents.length > 1) {
      setAgentPickerOpen(true);
      return;
    }
    setSelectedAgentId(null);
    setActiveSessionId(null);
  }, [availableAgents.length]);

  const handlePickAgent = useCallback((agent: Agent) => {
    setSelectedAgentId(agent.id);
    setActiveSessionId(null);
  }, []);

  // Apply the user's pick from the chat-sessions route (or "no session"
  // when they delete the active one in the sheet).
  const [appliedSelect, setAppliedSelect] = useState<typeof selectRequest>(null);
  if (selectRequest && selectRequest !== appliedSelect) {
    setAppliedSelect(selectRequest);
    setSelectedAgentId(null);
    setActiveSessionId(selectRequest.id);
  }
  useEffect(() => {
    if (selectRequest && selectRequest === appliedSelect) consumeSelect();
  }, [selectRequest, appliedSelect, consumeSelect]);

  const handleDeleteActive = useCallback(() => {
    if (!activeSession) return;
    Alert.alert(
      t("alerts.delete_title"),
      chatSessionDisplayTitle(activeSession.title, t),
      [
        { text: t("common:actions.cancel"), style: "cancel" },
        {
          text: t("alerts.delete_confirm"),
          style: "destructive",
          onPress: () => {
            const id = activeSession.id;
            setActiveSessionId(null);
            deleteSession.mutate(id);
          },
        },
      ],
      { cancelable: true },
    );
  }, [activeSession, deleteSession, t]);

  // ── Composer disabled-state ────────────────────────────────────────────
  const disabled =
    (!!issue && creating) ||
    !currentAgent ||
    accessRevoked ||
    availability === "none" ||
    isArchived === true ||
    !runtimeBound;
  const disabledReason = !currentAgent
    ? t("composer.no_agent")
    : accessRevoked
      ? t("composer.revoked")
      : availability === "none"
        ? t("composer.no_agents")
        : isArchived
          ? t("composer.archived")
          : !runtimeBound
            ? t("composer.runtime_required")
          : undefined;

  if (issue && (memberQuery.isLoading || agentQuery.isLoading)) {
    return <ActivityIndicator className="flex-1" />;
  }
  if (issue && (!memberRole || memberRole === "guest" ||
    (!issueSessionId && !availableAgents.some(isAgentRuntimeBound)))) {
    return (
      <View className="flex-1 bg-background items-center justify-center gap-3">
        <Text>{memberRole === "guest" ? t("alerts.no_permission_title") : t("picker.empty")}</Text>
        <Button variant="outline" onPress={() => {
          void memberQuery.refetch();
          void agentQuery.refetch();
        }}>
          <Text>{t("common:actions.retry")}</Text>
        </Button>
      </View>
    );
  }

  const notice = runtimeBound ? (
    <OfflineBanner compact={layout.composer !== "standard"} agentName={currentAgent?.name} availability={presenceAvailability} />
  ) : currentAgent ? (
    <RuntimeRequiredBanner agentName={currentAgent.name} />
  ) : null;
  // A fixed notice can consume the entire transcript in compact layouts.
  const scrollNotice = adaptive && layout.composer !== "standard";
  // The standard transcript needs 78dp for a timed paragraph and its
  // trailing space, plus the fixed 34dp connection notice.
  const historyHeight = layout.composer === "standard" ? 78 + 34 : layout.historyHeight;
  const history = (
    <>
      <ChatMessageList
        key={activeSessionId}
        layout={layout.composer}
        scrollEmptyState={adaptive}
        historyFooter={scrollNotice ? notice : null}
        messages={visibleMessages}
        loading={messagesLoading}
        hasSessions={sessions.length > 0}
        agent={currentAgent}
        onPickPrompt={(text) => setDraft(draftKey, text)}
        onQuickAction={handleQuickAction}
        quickActionsDisabled={sending || disabled}
        pendingTask={pendingTask}
        liveTaskMessages={liveTaskMessages}
        queuedMessages={queuedMessages}
        availability={presenceAvailability}
      />
      {!scrollNotice && notice}
    </>
  );
  const content = (
    <>
      {adaptive ? (
        <View style={{ flex: 1, minHeight: historyHeight, overflow: "hidden" }}>
          {history}
        </View>
      ) : history}
      <ChatComposer
        layout={layout.composer}
        key={`composer:${draftKey}`}
        mentionScope={draftKey}
        directChat
        value={draft}
        onChangeText={(next) => setDraft(draftKey, next)}
        onSend={submit}
        onStop={handleStop}
        sending={sending}
        allowStop={!checkingOpening && pendingTask?.status !== "queued"}
        allowSendWhileSending={!checkingOpening && pendingTask?.supports_queue === true}
        disabled={disabled}
        disabledReason={disabledReason}
      />
    </>
  );

  // Keep the bottom inset outside the controller's animated padding.
  return (
    <View className="flex-1 bg-background" style={issue ? { paddingBottom: insets.bottom } : undefined}>
      {issue ? (
        <Stack.Screen options={{
          title: [issue.identifier, currentAgent?.name].filter(Boolean).join(" · "),
          headerRight: () => {
            if (creating) return <ActivityIndicator />;
            if (activeSessionId || (currentAgent && availableAgents.length === 1)) return null;
            return (
              <IconButton
                name="people-outline"
                accessibilityLabel={t("picker.title")}
                onPress={() => setAgentPickerOpen(true)}
              />
            );
          },
        }} />
      ) : hideHeader ? null : (
        <Header
          center={
            <ChatTitleButton
              currentSession={activeSession}
              currentAgent={currentAgent}
              onPress={() => {
                if (!wsSlug) return;
                router.push({
                  pathname: "/[workspace]/chat-sessions",
                  params: { workspace: wsSlug },
                });
              }}
            />
          }
          right={
            <ChatSessionActions
              showMore={!!activeSession}
              onMorePress={handleDeleteActive}
              onNewPress={handleNewChat}
            />
          }
        />
      )}
      {availability === "none" ? <NoAgentBanner /> : null}
      {activeSessionId && (transcript.isError || pending.isError) && (
        <Button variant="ghost" onPress={() => {
          void transcript.refetch();
          void pending.refetch();
        }}>
          <Text>{t("projects:chat.refresh")}</Text>
        </Button>
      )}
      <KeyboardAvoidingView
        // Add only the native header to the local layout. Android's automatic
        // offset also counts the window's position on the display in split view.
        style={keyboardStyle}
        onLayout={measureHeader}
        keyboardVerticalOffset={headerHeight}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        className="flex-1"
      >
        {adaptive ? <View ref={contentRef} className="flex-1" onLayout={measureContent}>{content}</View> : content}
      </KeyboardAvoidingView>

      <AgentPickerSheet
        visible={agentPickerOpen}
        agents={availableAgents}
        currentAgentId={currentAgent?.id ?? null}
        onPick={handlePickAgent}
        onClose={() => setAgentPickerOpen(false)}
      />
    </View>
  );
}
