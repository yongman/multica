import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import { useFocusEffect } from "expo-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Project } from "@multica/core/types";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { ApiError } from "@/data/api";
import { agentListOptions } from "@/data/queries/agents";
import { chatKeys, projectSessionOptions } from "@/data/queries/chat";
import { memberListOptions } from "@/data/queries/members";
import { projectDetailOptions, projectKeys } from "@/data/queries/projects";
import { workspaceListOptions } from "@/data/queries/workspaces";
import { refreshQuery } from "@/data/realtime/query-refresh";
import { useT } from "@/lib/i18n";
import { useWSSubscriptions } from "@/lib/use-ws-subscriptions";
import { matchesProjectChat, projectChatAccess, projectChatScope, type ProjectChatBinding } from "@/lib/project-chat";
import { ProjectConversation } from "./project-conversation";

interface Props {
  project: Project;
  workspaceId: string;
  userId: string;
}

function ChatNotice({ message, retry }: { message?: string; retry?: () => void }) {
  const { t } = useT("projects");
  return (
    <View className="flex-1 items-center justify-center gap-3 px-6">
      {message ? <Text className="text-center text-sm text-muted-foreground">{message}</Text> : <ActivityIndicator />}
      {retry && (
        <Button variant="outline" onPress={retry}>
          <Text>{t("common:actions.retry")}</Text>
        </Button>
      )}
    </View>
  );
}

export function ProjectChat({ project, workspaceId, userId }: Props) {
  const { t } = useT("projects");
  const qc = useQueryClient();
  const projectId = project.id;
  const workspaces = useQuery({ ...workspaceListOptions(), staleTime: 0 });
  const members = useQuery({ ...memberListOptions(workspaceId), staleTime: 0 });
  const detail = useQuery({ ...projectDetailOptions(workspaceId, projectId), staleTime: 0 });
  const refreshAccess = useCallback(() => {
    void refreshQuery(qc, workspaceListOptions().queryKey);
    void refreshQuery(qc, memberListOptions(workspaceId).queryKey);
    void refreshQuery(qc, projectKeys.detail(workspaceId, projectId));
  }, [qc, workspaceId, projectId]);
  useWSSubscriptions((ws) => [
    ws.onReconnect(refreshAccess),
    ws.on("member:updated", ({ member }) => {
      if (member.user_id === userId) refreshAccess();
    }),
    ws.on("member:removed", (event) => {
      if (event.user_id === userId && event.workspace_id === workspaceId) refreshAccess();
    }),
    ws.on("workspace:updated", ({ workspace }) => {
      if (workspace.id === workspaceId) refreshAccess();
    }),
  ], [refreshAccess, userId, workspaceId]);
  const opened = useRef(false);
  useFocusEffect(useCallback(() => {
    if (opened.current) refreshAccess();
    opened.current = true;
  }, [refreshAccess]));

  if (workspaces.error || members.error) return <ChatNotice message={t("chat.failed")} retry={refreshAccess} />;
  if (detail.isPaused || members.isPaused || workspaces.isPaused) {
    return <ChatNotice message={t("chat.failed")} retry={refreshAccess} />;
  }
  if (![workspaces, members, detail].every((query) => query.isFetchedAfterMount)) {
    return <ChatNotice />;
  }
  const workspace = workspaces.data?.find((item) => item.id === workspaceId);
  const role = members.data?.find((member) => member.user_id === userId)?.role ?? null;
  const binding = projectChatAccess(project, workspaceId, userId, role, workspace?.feature_flags?.multica_v1 === true);
  if (typeof binding === "string") {
    return <ChatNotice message={t(`chat.${binding}`)} retry={refreshAccess} />;
  }
  return (
    <ProjectSession
      key={projectChatScope(binding)}
      binding={binding}
      archived={!!project.archived_at}
      refreshAccess={refreshAccess}
    />
  );
}

function ProjectSession({ binding, archived, refreshAccess }: {
  binding: ProjectChatBinding;
  archived: boolean;
  refreshAccess: () => void;
}) {
  const { t } = useT("projects");
  const qc = useQueryClient();
  const scope = projectChatScope(binding);
  const session = useQuery(projectSessionOptions(binding));
  const agents = useQuery({ ...agentListOptions(binding.workspaceId, { includeArchived: true }), staleTime: 0 });
  const agent = agents.data?.find((item) => item.id === binding.agentId);
  const [failure, setFailure] = useState<number>();
  const status = failure ?? (session.error instanceof ApiError ? session.error.status : undefined);
  const mismatch = session.isSuccess && !matchesProjectChat(binding, session.data);
  const staleBinding = mismatch || status === 404 || status === 409;
  useEffect(() => {
    if (staleBinding || status === 403) refreshAccess();
  }, [staleBinding, status, refreshAccess]);

  useWSSubscriptions((ws) => {
    const refreshAgent = ({ agent }: { agent: { id: string } }) => {
      if (agent.id !== binding.agentId) return;
      void refreshQuery(qc, agentListOptions(binding.workspaceId, { includeArchived: true }).queryKey);
      void refreshQuery(qc, chatKeys.projectSession(scope));
    };
    return [
      ws.on("agent:status", refreshAgent),
      ws.on("agent:archived", refreshAgent),
      ws.on("agent:restored", refreshAgent),
    ];
  }, [qc, binding.agentId, binding.workspaceId, scope]);

  const retry = async () => {
    refreshAccess();
    await Promise.all([session.refetch(), agents.refetch()]);
    setFailure(undefined);
  };
  if (session.error || failure !== undefined || mismatch || agents.error) {
    const message = status === 403 ? t("chat.forbidden") : staleBinding ? t("chat.unavailable") : t("chat.failed");
    return <ChatNotice message={message} retry={retry} />;
  }
  if (session.isPaused || agents.isPaused) return <ChatNotice message={t("chat.failed")} retry={retry} />;
  if (!session.isFetchedAfterMount || !session.data || !agents.isFetchedAfterMount) return <ChatNotice />;
  if (!agent) return <ChatNotice message={t("chat.forbidden")} retry={retry} />;
  return (
    <ProjectConversation
      binding={binding}
      agent={agent}
      archived={archived || session.data.status === "archived" || !!agent.archived_at}
      onFailure={setFailure}
    />
  );
}
