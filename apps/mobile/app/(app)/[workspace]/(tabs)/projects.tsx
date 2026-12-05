/**
 * Projects browse page. Flat FlatList over the workspace's projects.
 *
 * The tab-root header owns the title, top safe area and create button.
 *
 * Filters and ordering are client-side over the complete cached list.
 * WS `project:*` events keep the cache
 * fresh via the listing-level realtime hook (`useProjectsRealtime` in
 * `_layout.tsx`), so pull-to-refresh is rarely needed but kept for the
 * cellular-edge case where a WS reconnect missed events.
 */
import { useCallback, useMemo } from "react";
import {
  ActivityIndicator,
  FlatList,
  RefreshControl,
  View,
} from "react-native";
import { useQuery } from "@tanstack/react-query";
import { router } from "expo-router";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { Header } from "@/components/ui/header";
import { IconButton } from "@/components/ui/icon-button";
import { ProjectRow } from "@/components/project/project-row";
import { projectListOptions } from "@/data/queries/projects";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useProjectsViewStore } from "@/data/stores/projects-view-store";
import { visibleProjects, type ProjectListSort } from "@/lib/project-list";
import { useActionSheet } from "@/lib/use-action-sheet";
import { useT } from "@/lib/i18n";

const SORT_OPTIONS: ProjectListSort[] = ["updated", "priority"];

export default function ProjectsPage() {
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const wsSlug = useWorkspaceStore((s) => s.currentWorkspaceSlug);
  const { t } = useT("projects");
  const statusFilters = useProjectsViewStore((s) => s.statusFilters);
  const priorityFilters = useProjectsViewStore((s) => s.priorityFilters);
  const sort = useProjectsViewStore((s) => s.sort);
  const setSort = useProjectsViewStore((s) => s.setSort);
  const clearFilters = useProjectsViewStore((s) => s.clearFilters);
  const { showActionSheetWithOptions } = useActionSheet();
  const filterCount = statusFilters.length + priorityFilters.length;

  const { data, isLoading, error, refetch, isRefetching } = useQuery(
    projectListOptions(wsId),
  );

  const sorted = useMemo(
    () => visibleProjects(data ?? [], { statusFilters, priorityFilters }, sort),
    [data, statusFilters, priorityFilters, sort],
  );

  const openFilters = () => {
    if (wsSlug) router.push(`/${wsSlug}/projects-filter`);
  };

  const openSort = () => {
    showActionSheetWithOptions(
      {
        title: t("sort.title"),
        options: [...SORT_OPTIONS.map((option) => t(`sort.${option}`)), t("common:actions.cancel")],
        cancelButtonIndex: SORT_OPTIONS.length,
      },
      (index) => {
        const selected = SORT_OPTIONS[index];
        if (selected) setSort(selected);
      },
    );
  };

  const goCreate = useCallback(() => {
    if (wsSlug) router.push(`/${wsSlug}/project/new`);
  }, [wsSlug]);

  return (
    <View className="flex-1 bg-background">
      <Header title={t("navigation:tabs.projects")} right={<PlusButton onPress={goCreate} />} />
      <View className="flex-row items-center justify-between gap-2 px-4 py-2">
        <Button
          variant="outline"
          size="sm"
          onPress={openFilters}
          accessibilityLabel={t("filters.title")}
          className={filterCount ? "bg-accent" : ""}
        >
          <Text>{t("filters.title")}{filterCount ? ` (${filterCount})` : ""}</Text>
        </Button>
        <Button
          variant="outline"
          size="sm"
          onPress={openSort}
          accessibilityLabel={t("sort.current", { order: t(`sort.${sort}`) })}
          className="flex-shrink"
        >
          <Text numberOfLines={1}>{t(`sort.${sort}`)}</Text>
        </Button>
      </View>
      {filterCount > 0 ? (
        <Button variant="ghost" size="sm" className="self-start mx-4 mb-1" onPress={clearFilters}>
          <Text>{t("filters.clear")}</Text>
        </Button>
      ) : null}
      {isLoading ? (
        <View className="flex-1 items-center justify-center">
          <ActivityIndicator />
        </View>
      ) : error ? (
        <View className="px-4 gap-3 pt-4">
          <Text className="text-sm text-destructive">
            {t("errors.load_failed", {
              message: error instanceof Error ? error.message : "unknown",
            })}
          </Text>
          <Button variant="outline" onPress={() => refetch()}>
            <Text>{t("common:actions.retry")}</Text>
          </Button>
        </View>
      ) : (
        <FlatList
          data={sorted}
          keyExtractor={(item) => item.id}
          ItemSeparatorComponent={() => (
            <View className="h-px bg-border ml-4" />
          )}
          renderItem={({ item }) => (
            <ProjectRow
              project={item}
              onPress={() => {
                if (wsSlug) router.push(`/${wsSlug}/project/${item.id}`);
              }}
            />
          )}
          ListEmptyComponent={
            filterCount > 0 ? (
              <View className="flex-1 items-center justify-center px-6">
                <Text className="text-sm text-muted-foreground text-center">
                  {t("list.filtered_empty")}
                </Text>
              </View>
            ) : (
              <EmptyState onCreate={goCreate} />
            )
          }
          refreshControl={
            <RefreshControl refreshing={isRefetching} onRefresh={refetch} />
          }
          contentContainerClassName="pb-6"
          contentContainerStyle={sorted.length === 0 ? { flexGrow: 1 } : undefined}
        />
      )}
    </View>
  );
}

function PlusButton({ onPress }: { onPress: () => void }) {
  const { t } = useT("projects");
  return (
    <IconButton
      name="add"
      onPress={onPress}
      accessibilityLabel={t("navigation:routes.new_project")}
    />
  );
}

function EmptyState({ onCreate }: { onCreate: () => void }) {
  const { t } = useT("projects");
  return (
    <View className="flex-1 items-center justify-center px-6 gap-4">
      <Text className="text-base font-medium text-foreground">
        {t("list.empty")}
      </Text>
      <Button variant="default" onPress={onCreate}>
        <Text>{t("common:actions.create")}</Text>
      </Button>
    </View>
  );
}
