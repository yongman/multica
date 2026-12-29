import type { ChatMessage, ChatMessagesPage, ChatQueuedTask, ChatSession, MemberRole, Project } from "@multica/core/types";
import { chatLayout } from "./chat-layout";

export function projectChatLayout(height: number) {
  // Keep the tab strip in history when it would squeeze the composer.
  return chatLayout(height, 36 + 2 * 8);
}

export function projectChatAccess(
  project: Pick<Project, "id" | "workspace_id" | "lead_agent_id" | "chat_session_id" | "chat_session_owner_id">,
  workspaceId: string,
  userId: string,
  role: MemberRole | null,
  enabled: boolean,
) {
  if (role === "guest") return "forbidden";
  if (!enabled || project.lead_agent_id === undefined || project.chat_session_id === undefined) {
    return "unavailable";
  }
  if (!userId || !role || workspaceId !== project.workspace_id ||
    (project.chat_session_owner_id && project.chat_session_owner_id !== userId)) {
    return "forbidden";
  }
  if (!project.lead_agent_id) return "unconfigured";
  if (!project.chat_session_id) return "unavailable";
  return {
    workspaceId,
    userId,
    role,
    projectId: project.id,
    agentId: project.lead_agent_id,
    sessionId: project.chat_session_id,
  };
}

export type ProjectChatBinding = Exclude<ReturnType<typeof projectChatAccess>, string>;

export function projectChatScope(binding: ProjectChatBinding) {
  const { workspaceId, userId, projectId, agentId, sessionId } = binding;
  return ["project", workspaceId, userId, projectId, agentId, sessionId].join(":");
}

export function matchesProjectChat(binding: ProjectChatBinding, session: ChatSession | null) {
  return session?.is_project_main === true && session.id === binding.sessionId &&
    session.creator_id === binding.userId && session.workspace_id === binding.workspaceId &&
    session.project_id === binding.projectId && session.agent_id === binding.agentId;
}

/** Pages arrive newest first, but the rows in each page are chronological. */
export function projectChatMessages(sessionId: string, pages: ChatMessagesPage[]) {
  const messages = new Map<string, ChatMessage>();
  for (const page of [...pages].reverse()) {
    for (const message of page.messages) {
      if (message.chat_session_id !== sessionId || message.message_kind === "project_kickoff" ||
        message.message_kind === "project_checkin" || message.message_kind === "wakeup") continue;
      messages.set(message.id, message);
    }
  }
  return [...messages.values()];
}

export function isUserFollowup(task: ChatQueuedTask) {
  return !!task.message_id && !task.wakeup_id && (!task.message_kind || task.message_kind === "message");
}
