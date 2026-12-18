import { Modal, ScrollView, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { IconButton } from "@/components/ui/icon-button";
import { Text } from "@/components/ui/text";
import { useT } from "@/lib/i18n";

interface Props {
  content: string;
  onClose: () => void;
}

export function ChatTextSelection({ content, onClose }: Props) {
  const { t } = useT("issues");
  return (
    <Modal animationType="slide" onRequestClose={onClose}>
      <SafeAreaProvider>
        <SafeAreaView className="flex-1 bg-background">
          <View className="flex-row items-center gap-2 px-2 py-1">
            <IconButton
              name="close"
              accessibilityLabel={t("common:actions.close")}
              onPress={onClose}
            />
            <Text className="text-lg font-semibold">{t("comments.select_text")}</Text>
          </View>
          <Text className="px-4 pb-2 text-sm text-muted-foreground">
            {t("comments.select_text_hint")}
          </Text>
          <ScrollView className="flex-1" contentContainerClassName="px-4 py-3">
            <Text selectable className="leading-6">{content}</Text>
          </ScrollView>
        </SafeAreaView>
      </SafeAreaProvider>
    </Modal>
  );
}
