import { ActivityIndicator, View } from "react-native";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { useT } from "@/lib/i18n";

export function IssueSectionFooter({ section }: {
  section: {
    expanded: boolean;
    isFetching: boolean;
    error: Error | null | undefined;
    hasMore: boolean;
    retry: () => void;
    loadMore: () => void;
  };
}) {
  const { t } = useT("issues");
  if (!section.expanded || (!section.isFetching && !section.error && !section.hasMore)) return null;
  return (
    <View className="px-4 py-2 gap-2">
      {section.isFetching ? <ActivityIndicator accessibilityLabel={t("common:states.loading")} /> : null}
      {section.error ? (
        <>
          <Text className="text-sm text-destructive">
            {t("errors.load_failed", { message: section.error.message })}
          </Text>
          <Button variant="outline" onPress={section.retry}>
            <Text>{t("common:actions.retry")}</Text>
          </Button>
        </>
      ) : section.hasMore ? (
        <Button variant="outline" disabled={section.isFetching} onPress={section.loadMore}>
          <Text>{t("list.load_more")}</Text>
        </Button>
      ) : null}
    </View>
  );
}
