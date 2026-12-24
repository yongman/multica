import { useQueryClient } from "@tanstack/react-query";
import { useAuthStore } from "@/data/auth-store";
import { automationKeys } from "@/data/queries/automation";
import { memberListOptions } from "@/data/queries/members";
import { useWSSubscriptions } from "@/lib/use-ws-subscriptions";
import { refreshQuery } from "./query-refresh";

export function useAutomationRealtime() {
  const user = useAuthStore((s) => s.user?.id);
  const qc = useQueryClient();
  useWSSubscriptions(
    (client, ws) => {
      const refreshAutomation = () => {
        for (const query of qc.getQueryCache().findAll({ queryKey: automationKeys(ws) })) {
          void refreshQuery(qc, query.queryKey);
        }
      };
      const refresh = () => {
        void refreshQuery(qc, memberListOptions(ws).queryKey);
        refreshAutomation();
      };
      return [
        client.onReconnect(refresh),
        client.on("chat:wakeup_changed", refreshAutomation),
        client.on("member:updated", ({ member }) => {
          if (member.user_id === user) refresh();
        }),
        client.on("member:removed", (event) => {
          if (event.workspace_id === ws && event.user_id === user) refresh();
        }),
      ];
    },
    [qc, user],
  );
}
