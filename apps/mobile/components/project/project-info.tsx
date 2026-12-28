import { useState, type ReactNode } from "react";
import { Platform } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Text } from "@/components/ui/text";
import { useT } from "@/lib/i18n";
import { THEME } from "@/lib/theme";
import { useColorScheme } from "@/lib/use-color-scheme";

export function ProjectInfo({ children }: { children: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  const { colorScheme } = useColorScheme();
  const { t } = useT("projects");

  if (Platform.OS !== "android") return <>{children}</>;

  const label = t("detail.info");
  return (
    <Collapsible open={expanded} onOpenChange={setExpanded}>
      <CollapsibleTrigger
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded }}
        accessibilityActions={[{ name: expanded ? "collapse" : "expand" }]}
        onAccessibilityAction={({ nativeEvent }) => {
          if (nativeEvent.actionName === "expand") setExpanded(true);
          if (nativeEvent.actionName === "collapse") setExpanded(false);
        }}
        className="min-h-12 flex-row items-center gap-2 px-4 py-3 active:bg-secondary"
      >
        <Ionicons
          name={expanded ? "chevron-down" : "chevron-forward"}
          size={14}
          color={THEME[colorScheme].mutedForeground}
        />
        <Text className="text-sm font-medium text-muted-foreground">{label}</Text>
      </CollapsibleTrigger>
      <CollapsibleContent>{children}</CollapsibleContent>
    </Collapsible>
  );
}
