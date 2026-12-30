import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Alert, Platform, View } from "react-native";
import { useHeaderHeight } from "expo-router/react-navigation";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useFocusEffect, useIsFocused } from "expo-router";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Agent } from "@multica/core/types";
import { hideQueuedChatMessages } from "@multica/core/chat/pending";
import { canAssignAgentToIssue } from "@multica/core/permissions/rules";
import { ChatComposer } from "@/components/chat/chat-composer";
import { ChatMessageList } from "@/components/chat/chat-message-list";
import { OfflineBanner } from "@/components/chat/offline-banner";
import { RuntimeRequiredBanner } from "@/components/chat/runtime-required-banner";
import { ActorAvatar } from "@/components/ui/actor-avatar";
import { Button } from "@/components/ui/button";
import { KeyboardAvoidingView } from "@/components/ui/keyboard-avoiding-view";
import { Text } from "@/components/ui/text";
import { api, ApiError } from "@/data/api";
import { useChatSelectStore } from "@/data/chat-select-store";
import { chatKeys, pendingChatTaskOptions, projectHistoryOptions, sendProjectMessage, taskMessagesOptions } from "@/data/queries/chat";
import { appendProjectMessage, refreshProjectChat, seedAcceptedPendingTask } from "@/data/realtime/chat-ws-updaters";
import { refreshQuery } from "@/data/realtime/query-refresh";
import { useChatSessionRealtime } from "@/data/realtime/use-chat-session-realtime";
import { useChatDraftsStore, type ProjectSendIntent } from "@/data/stores/chat-drafts-store";
import { useSessionMutation } from "@/data/use-session-mutation";
import { queuedChatMessages } from "@/lib/chat-queued-messages";
import { sendFailureMessage } from "@/lib/dispatch-reason";
import { useT } from "@/lib/i18n";
import { isAgentRuntimeBound } from "@/lib/is-agent-runtime-bound";
import { useChatLayout } from "@/lib/use-chat-layout";
import { isUserFollowup, projectChatMessages, projectChatScope, type ProjectChatBinding } from "@/lib/project-chat";
import { useAgentPresence } from "@/lib/use-agent-presence";

interface Props {
  tabs: ReactNode;
  binding: ProjectChatBinding;
  agent: Agent;
  archived: boolean;
  onFailure: (status: number) => void;
}

function accessError(error: unknown) {
  return error instanceof ApiError && [401, 403, 404, 409].includes(error.status) ? error.status : undefined;
}

export function ProjectConversation({ binding, agent, archived, onFailure, tabs }: Props) {
  const { sessionId, workspaceId } = binding;
  const scope = projectChatScope(binding);
  const qc = useQueryClient();
  const { t } = useT("projects");
  const { t: chat } = useT("chat");
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  const [starterPress, setStarterPress] = useState(0);
  const headerHeight = useHeaderHeight();
  const { layout, contentRef, measureContent, measureTabs, keyboardStyle, measureHeader } = useChatLayout(sessionId, headerHeight);
  const { composer, scrollTabs, historyHeight } = layout;
  const compact = composer !== "standard";
  const draft = useChatDraftsStore((s) => s.drafts[scope] ?? "");
  const setDraft = useChatDraftsStore((s) => s.setDraft);
  const presence = useAgentPresence(workspaceId, agent.id);
  const availability = presence === "loading" ? undefined : presence.availability;
  const history = useInfiniteQuery(projectHistoryOptions(binding));
  const pending = useQuery({ ...pendingChatTaskOptions(sessionId), staleTime: 0, retry: false, gcTime: 0 });
  const task = pending.data;
  const trace = useQuery({ ...taskMessagesOptions(task?.task_id), staleTime: 0 });
  const messages = useMemo(() => projectChatMessages(sessionId, history.data?.pages ?? []), [sessionId, history.data]);
  const queue = queuedChatMessages({ ...task, queued_tasks: task?.queued_tasks?.filter(isUserFollowup) }, messages);
  const deleted = useCallback(() => onFailure(404), [onFailure]);
  useChatSessionRealtime(sessionId, deleted, scope);

  const refresh = useCallback(() => {
    refreshProjectChat(qc, scope, sessionId);
  }, [qc, scope, sessionId]);
  const opened = useRef(false);
  useFocusEffect(useCallback(() => {
    if (opened.current) {
      void refreshQuery(qc, chatKeys.projectSession(scope));
      refresh();
      const active = qc.getQueryData<typeof task>(chatKeys.pendingTask(sessionId));
      if (active?.task_id) void refreshQuery(qc, chatKeys.taskMessages(active.task_id));
    }
    opened.current = true;
    return () => useChatSelectStore.getState().clear();
  }, [qc, refresh, scope, sessionId]));

  const lastMessage = messages.at(-1)?.id;
  const loaded = history.data !== undefined;
  useEffect(() => {
    if (focused && loaded) void api.markChatSessionRead(sessionId).catch(() => {});
  }, [focused, loaded, sessionId, lastMessage]);

  const historyError = accessError(history.error);
  const retryPage = history.isFetchNextPageError && historyError === 404;
  const denied = accessError(pending.error) ?? (retryPage ? undefined : historyError);
  useEffect(() => {
    if (denied) onFailure(denied);
  }, [denied, onFailure]);

  const runtimeBound = isAgentRuntimeBound(agent);
  const allowed = canAssignAgentToIssue(agent, binding).allowed;
  const disabledReason = archived ? chat("composer.archived")
    : !allowed ? chat("composer.revoked")
    : !runtimeBound ? chat("composer.runtime_required") : undefined;
  const send = useSessionMutation({
    networkMode: "always",
    mutationFn: (input: ProjectSendIntent) => sendProjectMessage(binding, input, task),
    onSuccess: (result, input) => {
      if (!qc.getQueryState(chatKeys.projectHistory(scope))) return;
      appendProjectMessage(qc, scope, {
        id: result.message_id,
        chat_session_id: sessionId,
        task_id: result.message_task_id ?? result.task_id,
        created_at: result.message_created_at ?? result.created_at,
        content: input.content,
        role: "user",
      });
      if (!result.steered) {
        seedAcceptedPendingTask(qc, { ...result, chat_session_id: sessionId, content: input.content });
      }
      refresh();
    },
    onError: (error) => {
      if (!qc.getQueryState(chatKeys.projectHistory(scope))) return;
      const status = accessError(error);
      if (status) onFailure(status);
      else refresh();
      Alert.alert(chat("alerts.not_sent"), sendFailureMessage(error, chat));
    },
  });
  const stop = useSessionMutation({
    networkMode: "always",
    mutationFn: (id: string) => api.cancelTaskById(id),
    onSettled: refresh,
  });

  if (denied || !loaded || !pending.data) {
    if (denied || history.isLoading || pending.isLoading) return <>{tabs}<ActivityIndicator className="flex-1" /></>;
    return (
      <>
        {tabs}
        <View className="flex-1 items-center justify-center gap-3">
          <Text>{t("chat.failed")}</Text>
          <Button variant="outline" onPress={refresh}><Text>{t("common:actions.retry")}</Text></Button>
        </View>
      </>
    );
  }
  const syncFailed = history.isRefetchError || pending.isError;
  const disabled = !!disabledReason || syncFailed || send.isPending;
  const sendMessage = async (content: string, attachmentIds: string[], options?: { queue?: boolean }) => {
    if (disabled || !focused) throw new Error("Project chat unavailable");
    return send.mutateAsync({
      content, attachmentIds, explicitQueue: options?.queue === true,
    });
  };
  const starter = t("chat.starter");
  const visibleMessages = hideQueuedChatMessages(messages, task);
  const empty = !visibleMessages.length && !task?.task_id && !queue.length && !history.hasNextPage;
  const header = (
    <>
      <View className="flex-row items-center gap-2 border-b border-border px-4 pb-2">
        <ActorAvatar type="agent" id={agent.id} size={28} showPresence />
        <Text numberOfLines={1} className="flex-1 text-sm font-medium">{t("chat.private", { name: agent.name })}</Text>
        {send.isPending && <ActivityIndicator size="small" />}
      </View>
      {syncFailed && (
        <Button variant="ghost" onPress={refresh}><Text>{t("chat.refresh")}</Text></Button>
      )}
    </>
  );
  const notice = !archived && allowed && (runtimeBound ? (
    <OfflineBanner compact={compact} agentName={agent.name} availability={availability} />
  ) : <RuntimeRequiredBanner agentName={agent.name} />);
  const older = history.hasNextPage ? (
    <Button variant="ghost" disabled={history.isFetching} onPress={() => void history.fetchNextPage()}>
      {history.isFetchingNextPage ? <ActivityIndicator /> : (
        <Text>{history.isFetchNextPageError ? t("common:actions.retry") : t("chat.older")}</Text>
      )}
    </Button>
  ) : undefined;
  const emptyState = (
    <View className="items-center justify-center gap-4 px-6" style={{ flexGrow: 1 }}>
      <Text className="text-sm text-muted-foreground">{t("chat.empty")}</Text>
      {!disabled && !draft && (
        <Button variant="outline" className="h-auto py-3" onPress={() => {
          setDraft(scope, starter);
          setStarterPress((count) => count + 1);
        }}>
          <Text className="text-center">{starter}</Text>
        </Button>
      )}
    </View>
  );
  // On short screens keep header, notices and starter actions scrollable
  // with history instead of reserving fixed rows above the send button.
  const tabStrip = Platform.OS === "android" ? <View onLayout={measureTabs}>{tabs}</View> : tabs;
  const historyHeader = compact ? (
    <>
      {scrollTabs && tabStrip}
      {header}
      {older}
      {empty && emptyState}
    </>
  ) : older;
  return (
    <KeyboardAvoidingView
      className="flex-1"
      // The controller uses window height. Screen coordinates also include
      // the split window's origin and can arrive after the keyboard opens.
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={keyboardStyle}
      onLayout={measureHeader}
      keyboardVerticalOffset={Platform.OS === "ios" ? insets.top + 44 : headerHeight}
    >
      <View ref={contentRef} className="flex-1" onLayout={Platform.OS === "android" ? measureContent : undefined}>
        {!scrollTabs && tabStrip}
        {!compact && header}
        <View style={{ flex: 1, minHeight: historyHeight, overflow: "hidden" }}>
          <ChatMessageList
            layout={composer}
            messages={visibleMessages}
            loading={false}
            hasSessions
            agent={agent}
            onPickPrompt={(text) => setDraft(scope, text)}
            onQuickAction={(action) => sendMessage(action.prompt, [])}
            quickActionsDisabled={!!task?.task_id || disabled}
            pendingTask={task}
            liveTaskMessages={trace.data}
            queuedMessages={queue}
            availability={availability}
            historyHeader={historyHeader}
            historyFooter={compact && notice ? notice : null}
            emptyState={emptyState}
          />
        </View>
        {!compact && notice}
        <ChatComposer
          layout={composer}
          expandTrigger={starterPress ? String(starterPress) : undefined}
          mentionScope={scope}
          value={draft}
          onChangeText={(text) => setDraft(scope, text)}
          onSend={sendMessage}
          onStop={() => { if (task?.task_id) stop.mutate(task.task_id); }}
          sending={!!task?.task_id}
          allowStop={!disabled && !stop.isPending && task?.status !== "queued"}
          allowSendWhileSending={task?.supports_queue === true}
          canSupplement={task?.can_supplement}
          disabled={disabled}
          disabledReason={disabledReason}
        />
      </View>
    </KeyboardAvoidingView>
  );
}
