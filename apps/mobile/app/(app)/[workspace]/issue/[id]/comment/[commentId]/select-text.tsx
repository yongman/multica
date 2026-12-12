import { ActivityIndicator, ScrollView, View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { isDeletedComment } from "@multica/core/issues/comment-deletion";
import { Text } from "@/components/ui/text";
import { issueTimelineOptions } from "@/data/queries/issues";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useT } from "@/lib/i18n";

export default function CommentSelectTextRoute() {
  const { id, commentId } = useLocalSearchParams<{ id: string; commentId: string }>();
  const wsId = useWorkspaceStore((state) => state.currentWorkspaceId);
  const { t } = useT("issues");
  const { data, isPending, isError } = useQuery(issueTimelineOptions(wsId, id));
  const entry = data?.find((item) => item.type === "comment" && item.id === commentId);
  const content = entry && !isDeletedComment(entry) ? entry.content : null;

  return (
    <View className="flex-1">
      <View className="gap-1 px-4 pt-3 pb-2">
        <Text className="text-lg font-semibold">{t("comments.select_text")}</Text>
        {content ? (
          <Text className="text-sm text-muted-foreground">{t("comments.select_text_hint")}</Text>
        ) : null}
      </View>
      <ScrollView className="flex-1" contentContainerClassName="px-4 py-3">
        {content ? (
          <Text selectable className="leading-6">{content}</Text>
        ) : isPending ? (
          <ActivityIndicator />
        ) : (
          <Text className="text-muted-foreground">
            {isError ? t("common:states.error") : t("comments.deleted")}
          </Text>
        )}
      </ScrollView>
    </View>
  );
}
