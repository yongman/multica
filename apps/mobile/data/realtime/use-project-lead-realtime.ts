import { useQueryClient } from "@tanstack/react-query";
import type { AgentStatusPayload } from "@multica/core/types";
import { agentListOptions } from "@/data/queries/agents";
import { chatKeys } from "@/data/queries/chat";
import { projectChatScope, type ProjectChatBinding } from "@/lib/project-chat";
import { useWSSubscriptions } from "@/lib/use-ws-subscriptions";
import { refreshQuery } from "./query-refresh";

export function useProjectLeadRealtime(binding: ProjectChatBinding) {
  const qc = useQueryClient();
  const { agentId, workspaceId } = binding;
  const scope = projectChatScope(binding);
  useWSSubscriptions((ws, wsId) => {
    if (wsId !== workspaceId) return;
    const refreshAgent = (event: AgentStatusPayload) => {
      const id = "agent" in event ? event.agent.id : event.agent_id;
      if (id !== agentId) return;
      void refreshQuery(qc, agentListOptions(wsId, { includeArchived: true }).queryKey);
      void refreshQuery(qc, chatKeys.projectSession(scope));
    };
    return [
      ws.on("agent:status", refreshAgent),
      ws.on("agent:archived", refreshAgent),
      ws.on("agent:restored", refreshAgent),
    ];
  }, [qc, agentId, workspaceId, scope]);
}
