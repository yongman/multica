import { useLayoutEffect, useRef } from "react";
import { Platform } from "react-native";
import { router, useNavigation } from "expo-router";
import type { Issue } from "@multica/core/types";
import { currentSessionEpoch, sessionEpochChanged } from "@/data/session-epoch";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useIsGuest } from "@/lib/use-is-guest";

export function useIssueChatAction(issue?: Issue) {
  const navigation = useNavigation();
  const guest = useIsGuest();
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const id = issue?.workspace_id === wsId && !guest ? issue.id : null;
  // Android dismisses the menu asynchronously. A recycled row can already
  // represent another issue when its old selection callback fires.
  const current = useRef(id);
  useLayoutEffect(() => {
    current.current = id;
    return () => { current.current = null; };
  }, [id]);

  if (Platform.OS !== "android" || !id) return;
  const epoch = currentSessionEpoch();
  return () => {
    const { currentWorkspaceId, currentWorkspaceSlug } = useWorkspaceStore.getState();
    if (current.current !== id || !navigation.isFocused() || sessionEpochChanged(epoch) ||
      currentWorkspaceId !== wsId || !currentWorkspaceSlug) return;
    router.navigate({
      pathname: "/[workspace]/chat-sessions",
      params: { workspace: currentWorkspaceSlug, issueId: id },
    });
  };
}
