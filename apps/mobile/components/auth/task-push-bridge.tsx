import { useEffect } from "react";
import { AppState } from "react-native";
import NetInfo from "@react-native-community/netinfo";
import { router } from "expo-router";
import { useAuthStore } from "@/data/auth-store";
import { currentSessionEpoch, sessionEpochChanged } from "@/data/session-epoch";
import { taskPush } from "@/data/push/native";
import { acknowledgePushTap, clearPushSession, flushPushRevocations, resolvePushTap, synchronizePush } from "@/data/push/session";

/** Mounted once per app. Realtime updates caches; only FCM displays alerts. */
export function TaskPushBridge() {
  const userID = useAuthStore((s) => s.user?.id);
  useEffect(() => {
    if (!taskPush) return;
    let disposed = false;
    const at = currentSessionEpoch();
    const refreshOnce = async () => {
      void flushPushRevocations();
      if (!userID || disposed || sessionEpochChanged(at)) return;
      await synchronizePush(userID);
      if (disposed || sessionEpochChanged(at)) return;
      const opened = await resolvePushTap();
      if (!opened || disposed || sessionEpochChanged(at)) return;
      const { target, deliveryID } = opened;
      if (target.kind === "chat") {
        // Chat selection is owned by its workspace-mounted screen. Enter the
        // source workspace's list rather than restoring another workspace's pointer.
        router.push({ pathname: "/[workspace]/chat-sessions", params: { workspace: target.workspace } });
      } else {
        router.push({
          pathname: "/[workspace]/issue/[id]",
          params: {
            workspace: target.workspace, id: target.issue_id,
            highlight: target.comment_id ?? undefined, h: deliveryID,
          },
        });
      }
      acknowledgePushTap(deliveryID);
    };
    let refreshing = false;
    let rerun = false;
    const refresh = async () => {
      if (refreshing) { rerun = true; return; }
      refreshing = true;
      try {
        do {
          rerun = false;
          await refreshOnce();
        } while (rerun && !disposed && !sessionEpochChanged(at));
      } catch { /* A failed navigation retains the tap for the next refresh. */ }
      finally { refreshing = false; }
    };
    if (!userID) {
      taskPush.retire();
      clearPushSession();
    }
    void refresh();
    const app = AppState.addEventListener("change", (state) => {
      if (state === "active") void refresh();
    });
    const network = NetInfo.addEventListener((state) => {
      if (state.isConnected && AppState.currentState === "active") void refresh();
    });
    const token = taskPush.addListener("registrationChanged", () => { void refresh(); });
    const tap = taskPush.addListener("tap", () => { void refresh(); });
    return () => { disposed = true; app.remove(); network(); token.remove(); tap.remove(); };
  }, [userID]);
  return null;
}
