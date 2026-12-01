/** Project issues use concrete status sections, like the other issue lists. */
import { View } from "react-native";
import { router } from "expo-router";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { IssueSectionHeader } from "@/components/issue/issue-section-header";
import { IssueSectionFooter } from "@/components/issue/issue-section-footer";
import { IssueRow } from "@/components/issue/issue-row";
import { IssuesLoading } from "@/components/issue/issues-loading";
import { issueGroupQuery } from "@/data/queries/issue-groups";
import { useWorkspaceStore } from "@/data/workspace-store";
import { usePagedIssueSections } from "@/lib/use-paged-issue-sections";
import { useIssueStatuses } from "@/lib/use-issue-statuses";
import { useT } from "@/lib/i18n";

interface Props {
  projectId: string;
  onCreateIssue?: () => void;
}

export function ProjectRelatedIssues({ projectId, onCreateIssue }: Props) {
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const wsSlug = useWorkspaceStore((s) => s.currentWorkspaceSlug);
  const { t } = useT("issues");
  const catalog = useIssueStatuses();
  const { sections, total, toggleSection, isLoading, error, refetch } = usePagedIssueSections(
    wsId, issueGroupQuery({ projectId }), catalog.statuses,
  );

  const navigateToIssue = (id: string) => {
    if (wsSlug) router.push(`/${wsSlug}/issue/${id}`);
  };

  if (isLoading) return <IssuesLoading />;

  if (error) {
    return (
      <View className="px-4 py-6 gap-3">
        <Text className="text-sm text-destructive">
          {t("errors.load_failed", {
            message: error instanceof Error ? error.message : "unknown",
          })}
        </Text>
        <Button variant="outline" onPress={() => refetch()}>
          <Text>{t("common:actions.retry")}</Text>
        </Button>
      </View>
    );
  }

  return (
    <View>
      <View className="flex-row items-center justify-between gap-3 px-4 py-3">
        <Text className="shrink text-sm font-medium">
          {t("projects:detail.related_issues")}
        </Text>
        {onCreateIssue && (
          <Button variant="outline" size="sm" onPress={onCreateIssue}>
            <Text>{t("navigation:routes.new_issue")}</Text>
          </Button>
        )}
      </View>
      {total === 0 && (
        <View className="px-4 py-3">
          <Text className="text-sm text-muted-foreground">{t("list.empty")}</Text>
        </View>
      )}
      {sections.map((section) => {
        const { status, count, expanded, data: issues } = section;
        return (
          <View key={status}>
            <IssueSectionHeader
              status={status}
              count={count}
              expanded={expanded}
              onPress={() => toggleSection(status)}
            />
            {issues.map((issue) => (
              <IssueRow
                key={issue.id}
                issue={issue}
                allowCompletion
                onPress={() => navigateToIssue(issue.id)}
              />
            ))}
            <IssueSectionFooter section={section} />
          </View>
        );
      })}
    </View>
  );
}
