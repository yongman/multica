import { router } from "expo-router";
import { Pressable, View } from "react-native";
import type { AgentQuestion, AgentQuestionAnswer, TimelineEntry } from "@multica/core/types";
import { Text } from "@/components/ui/text";
import { questionScope, useQuestionDrafts } from "@/data/stores/question-drafts-store";
import { answerMatchesQuestion, questionStatus } from "@/data/question";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useT } from "@/lib/i18n";

export function QuestionCard({ issueId, question, entry, answer }: {
  issueId: string;
  question: AgentQuestion;
  entry: TimelineEntry;
  answer?: AgentQuestionAnswer | null;
}) {
  const { t } = useT("issues");
  const workspace = useWorkspaceStore(s => s.currentWorkspaceSlug);
  const wsId = useWorkspaceStore(s => s.currentWorkspaceId);
  const scope = questionScope(wsId ?? "", issueId, entry.id);
  const checking = useQuestionDrafts(state => state.cards[scope]?.checking);
  const savedWithoutRun = useQuestionDrafts(state => state.cards[scope]?.savedWithoutRun);
  const status = questionStatus(entry);
  const mapped = answer && !checking && answerMatchesQuestion(question, answer) ? answer : undefined;
  return (
    <Pressable
      accessibilityRole="button"
      disabled={!workspace}
      onPress={() => workspace && router.push({
        pathname: "/[workspace]/issue/[id]/comment/[commentId]/question",
        params: { workspace, id: issueId, commentId: entry.id },
      })}
      className="min-w-0 gap-3 rounded-lg border border-border bg-background p-3 active:bg-secondary"
    >
      {question.questions.map(item => {
        const value = mapped?.answers.find(a => a.question_id === item.id);
        const labels = item.options.filter(option => value?.option_ids.includes(option.id)).map(option => option.label);
        if (value?.other) labels.push(value.other);
        return (
          <View key={item.id} className="gap-1">
            <Text className="text-sm font-semibold">{item.title}</Text>
            {mapped && <Text className="text-sm">{labels.join(" · ") || t("question.skipped")}</Text>}
          </View>
        );
      })}
      <Text className="text-sm font-medium text-muted-foreground">
        {checking === "verifying" ? t("question.unconfirmed")
          : checking ? t("common:states.saving") : t(`question.${status}`)} ›
      </Text>
      {savedWithoutRun && savedWithoutRun === entry.question_answer_comment_id && (
        <Text accessibilityRole="alert" className="text-sm">{t("question.saved_without_run")}</Text>
      )}
    </Pressable>
  );
}
