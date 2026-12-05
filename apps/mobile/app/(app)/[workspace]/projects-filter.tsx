import { Pressable, ScrollView, View } from "react-native";
import { router } from "expo-router";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { ProjectStatusIcon } from "@/components/ui/project-status-icon";
import { ProjectPriorityIcon } from "@/components/ui/project-priority-icon";
import { useProjectsViewStore } from "@/data/stores/projects-view-store";
import {
  PROJECT_STATUSES,
  PROJECT_PRIORITIES,
  projectStatusLabel,
  projectPriorityLabel,
} from "@/lib/project-status";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export default function ProjectsFilterRoute() {
  const { t } = useT("projects");
  const statusFilters = useProjectsViewStore((s) => s.statusFilters);
  const priorityFilters = useProjectsViewStore((s) => s.priorityFilters);
  const toggleStatus = useProjectsViewStore((s) => s.toggleStatusFilter);
  const togglePriority = useProjectsViewStore((s) => s.togglePriorityFilter);
  const clearFilters = useProjectsViewStore((s) => s.clearFilters);
  const hasFilters = statusFilters.length > 0 || priorityFilters.length > 0;

  return (
    <View className="flex-1 bg-background">
      <View className="flex-row items-center justify-between px-4 pt-3 pb-2">
        <Text className="flex-1 text-base font-semibold text-foreground">
          {t("filters.title")}
        </Text>
        <Button variant="ghost" size="sm" onPress={() => router.back()}>
          <Text>{t("common:actions.done")}</Text>
        </Button>
      </View>
      <ScrollView
        className="flex-1"
        contentContainerClassName="pb-8"
        showsVerticalScrollIndicator={false}
      >
        <SectionLabel>{t("properties.status")}</SectionLabel>
        {PROJECT_STATUSES.map((status) => {
          const checked = statusFilters.includes(status);
          return (
            <Pressable
              key={status}
              accessibilityRole="checkbox"
              accessibilityLabel={projectStatusLabel(status)}
              aria-checked={checked}
              onPress={() => toggleStatus(status)}
              className={cn(
                "flex-row items-center gap-3 px-4 py-3 active:bg-secondary",
                checked && "bg-secondary/60",
              )}
            >
              <ProjectStatusIcon status={status} size={18} />
              <Text className="flex-1 text-sm text-foreground">
                {projectStatusLabel(status)}
              </Text>
              {checked ? <Text className="text-primary">✓</Text> : null}
            </Pressable>
          );
        })}
        <SectionLabel>{t("properties.priority")}</SectionLabel>
        {PROJECT_PRIORITIES.map((priority) => {
          const checked = priorityFilters.includes(priority);
          return (
            <Pressable
              key={priority}
              accessibilityRole="checkbox"
              accessibilityLabel={projectPriorityLabel(priority)}
              aria-checked={checked}
              onPress={() => togglePriority(priority)}
              className={cn(
                "flex-row items-center gap-3 px-4 py-3 active:bg-secondary",
                checked && "bg-secondary/60",
              )}
            >
              <ProjectPriorityIcon priority={priority} size={18} />
              <Text className="flex-1 text-sm text-foreground">
                {projectPriorityLabel(priority)}
              </Text>
              {checked ? <Text className="text-primary">✓</Text> : null}
            </Pressable>
          );
        })}
        {hasFilters ? (
          <Button variant="ghost" className="mx-4 mt-3" onPress={clearFilters}>
            <Text>{t("filters.clear")}</Text>
          </Button>
        ) : null}
      </ScrollView>
    </View>
  );
}

function SectionLabel({ children }: { children: string }) {
  return (
    <View className="px-4 pt-3 pb-1.5">
      <Text className="text-xs uppercase tracking-wider text-muted-foreground font-medium">
        {children}
      </Text>
    </View>
  );
}
