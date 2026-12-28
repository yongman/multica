/**
 * Description block. Renders markdown via the standalone mobile markdown
 * renderer at apps/mobile/lib/markdown/. Empty / null descriptions show
 * a muted "No description." placeholder rather than collapsing the block,
 * so the layout above the timeline stays stable when the user adds a
 * description later.
 */
import { View } from "react-native";
import type { Attachment } from "@multica/core/types";
import { Text } from "@/components/ui/text";
import { Markdown } from "@/lib/markdown";
import { useT } from "@/lib/i18n";

export function IssueDescription({
  attachments,
  description,
}: {
  attachments?: Attachment[];
  description: string | null;
}) {
  const { t } = useT("issues");

  if (!description || description.trim().length === 0) {
    return (
      <View className="px-4 pb-4">
        <Text className="text-sm text-muted-foreground italic">
          {t("detail.no_description")}
        </Text>
      </View>
    );
  }
  return (
    <View className="px-4 pb-4">
      <Markdown content={description} attachments={attachments} />
    </View>
  );
}
