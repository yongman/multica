import { ActivityIndicator, Platform, View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import { useQuery } from "@tanstack/react-query";
import { DirectChat } from "@/components/chat/direct-chat";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { issueDetailOptions } from "@/data/queries/issues";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useT } from "@/lib/i18n";

export default function IssueChat() {
  const headerHeight = useHeaderHeight();
  const { workspace, id } = useLocalSearchParams<{ workspace: string; id: string }>();
  const wsId = useWorkspaceStore((s) =>
    s.currentWorkspaceSlug === workspace ? s.currentWorkspaceId : null,
  );
  const { t } = useT("chat");
  const detail = useQuery(issueDetailOptions(wsId, id));
  const issue = detail.data;
  if (Platform.OS === "android" && wsId && issue?.workspace_id === wsId &&
    issue.id === id && issue.identifier) {
    return <DirectChat key={`${wsId}:${id}`} issue={issue} headerHeight={headerHeight} />;
  }
  return (
    <View className="flex-1 items-center justify-center bg-background gap-3">
      {detail.isLoading ? <ActivityIndicator /> : (
        <>
          <Text>{t("composer.unavailable")}</Text>
          {wsId && <Button variant="outline" onPress={() => detail.refetch()}>
            <Text>{t("common:actions.retry")}</Text>
          </Button>}
        </>
      )}
    </View>
  );
}
