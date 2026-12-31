import { useMemo, useState } from "react";
import { ActivityIndicator, Alert, FlatList, Keyboard, Pressable, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import { useQuery } from "@tanstack/react-query";
import type { ChatSession } from "@multica/core/types";
import { Button } from "@/components/ui/button";
import { KeyboardAvoidingView } from "@/components/ui/keyboard-avoiding-view";
import { TextField } from "@/components/ui/text-field";
import { useAuthStore } from "@/data/auth-store";
import { agentListOptions } from "@/data/queries/agents";
import { Text } from "@/components/ui/text";
import { ActorAvatar } from "@/components/ui/actor-avatar";
import { canResumeIssueChat, chatSessionsOptions } from "@/data/queries/chat";
import { useDeleteChatSession } from "@/data/mutations/chat";
import { useChatSessionPickerStore } from "@/data/stores/chat-session-picker-store";
import { useWorkspaceStore } from "@/data/workspace-store";
import { cn } from "@/lib/utils";
import { chatSessionDisplayTitle } from "@/lib/chat-session-title";
import { useT } from "@/lib/i18n";

export default function ChatSessionsRoute() {
  const { workspace, issueId } = useLocalSearchParams<{ workspace: string; issueId?: string }>();
  const headerHeight = useHeaderHeight();
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceSlug === workspace ? s.currentWorkspaceId : null);
  const userId = useAuthStore((s) => s.user?.id);
  const [search, setSearch] = useState("");
  const { t } = useT("chat");
  const sessions = useQuery({ ...chatSessionsOptions(wsId), refetchOnMount: issueId ? "always" : true });
  const agents = useQuery(agentListOptions(issueId ? wsId : null));
  const names = useMemo(() => new Map(agents.data?.map((a) => [a.id, a.name])), [agents.data]);
  const query = search.trim().toLowerCase();
  const rows = useMemo(() => {
    const list = sessions.data ?? [];
    if (!issueId) return list;
    return list.filter((s) => canResumeIssueChat(s, wsId, userId) &&
      (!query || chatSessionDisplayTitle(s.title, t).toLowerCase().includes(query) ||
        names.get(s.agent_id)?.toLowerCase().includes(query)));
  }, [sessions.data, issueId, wsId, userId, query, names, t]);
  const activeSessionId = useChatSessionPickerStore((s) => s.activeSessionId);
  const requestSelect = useChatSessionPickerStore((s) => s.requestSelect);
  const deleteSession = useDeleteChatSession();

  const confirmDelete = (session: ChatSession) => {
    Alert.alert(
      t("alerts.delete_title"),
      chatSessionDisplayTitle(session.title, t),
      [
        { text: t("common:actions.cancel"), style: "cancel" },
        {
          text: t("alerts.delete_confirm"),
          style: "destructive",
          onPress: () => {
            deleteSession.mutate(session.id);
            // If we just deleted the active one, the chat tab clears its
            // local activeSessionId via the picker-store request.
            if (session.id === activeSessionId) {
              requestSelect(null);
            }
          },
        },
      ],
      { cancelable: true },
    );
  };

  function select(session?: ChatSession) {
    if (!wsId || wsId !== useWorkspaceStore.getState().currentWorkspaceId) return;
    if (issueId) {
      Keyboard.dismiss();
      // Replace the sheet so Back returns directly to the originating issue or list.
      router.replace({
        pathname: "/[workspace]/issue/[id]/chat",
        params: { workspace, id: issueId, ...(session && { sessionId: session.id }) },
      });
    } else if (session) {
      requestSelect(session.id);
      router.back();
    }
  }

  const loading = sessions.isPending || (issueId && (agents.isPending || (sessions.isFetching && !rows.length)));
  const failed = sessions.isError || (issueId && agents.isError);
  const content = (
    <View className="flex-1 bg-background">
      <View className="px-4 pt-4 pb-3 gap-2">
        <View className="flex-row items-center justify-between gap-2">
          <Text className="flex-1 text-base font-semibold text-foreground">
            {issueId ? t("sessions.choose") : t("sessions.title")}
          </Text>
          {issueId && (
            <Button variant="outline" disabled={!wsId} onPress={() => select()}>
              <Text>{t("sessions.new_chat")}</Text>
            </Button>
          )}
        </View>
        {issueId && (
          <TextField
            value={search}
            onChangeText={setSearch}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder={t("sessions.search")}
            accessibilityLabel={t("sessions.search")}
          />
        )}
      </View>
      {failed ? (
        <View className="items-center gap-3 px-4 py-8">
          <Text className="text-sm text-muted-foreground">{t("sessions.load_error")}</Text>
          <Button variant="outline" onPress={() => {
            if (sessions.isError) void sessions.refetch();
            if (agents.isError) void agents.refetch();
          }}>
            <Text>{t("common:actions.retry")}</Text>
          </Button>
        </View>
      ) : loading ? (
        <ActivityIndicator className="py-8" />
      ) : (
        <FlatList
          data={rows}
          keyExtractor={(session) => session.id}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          ListEmptyComponent={
            <Text className="px-4 py-8 text-sm text-muted-foreground text-center">
              {query ? t("sessions.no_matches") : t("sessions.empty")}
            </Text>
          }
          renderItem={({ item: session }) => {
            const selected = !issueId && session.id === activeSessionId;
            return (
              <Pressable
                accessibilityRole="button"
                onPress={() => select(session)}
                onLongPress={issueId ? undefined : () => confirmDelete(session)}
                className={cn(
                  "flex-row items-center gap-3 px-4 py-3 active:bg-secondary",
                  selected && "bg-secondary/60",
                )}
              >
                <View
                  className={cn(
                    "h-2 w-2 rounded-full",
                    session.has_unread ? "bg-primary" : "bg-transparent",
                  )}
                />
                <ActorAvatar
                  type="agent"
                  id={session.agent_id}
                  size={32}
                  showPresence
                />
                <View className="flex-1">
                  <Text
                    className={cn(
                      "text-sm text-foreground",
                      session.has_unread && "font-semibold",
                    )}
                    numberOfLines={1}
                  >
                    {chatSessionDisplayTitle(session.title, t)}
                  </Text>
                  {issueId ? (
                    <Text className="text-xs text-muted-foreground mt-0.5" numberOfLines={1}>
                      {names.get(session.agent_id) || session.agent_id}
                    </Text>
                  ) : session.status === "archived" ? (
                    <Text className="text-xs text-muted-foreground mt-0.5">
                      {t("sessions.archived")}
                    </Text>
                  ) : null}
                </View>
                {selected ? (
                  <Text className="text-sm text-primary font-semibold">✓</Text>
                ) : null}
              </Pressable>
            );
          }}
        />
      )}
    </View>
  );
  return issueId ? (
    <KeyboardAvoidingView className="flex-1" keyboardVerticalOffset={headerHeight}>
      {content}
    </KeyboardAvoidingView>
  ) : content;
}
