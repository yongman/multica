import { useEffect, useRef } from "react";
import { ActivityIndicator, Platform, ScrollView, View, type TextInput } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import { useQuery } from "@tanstack/react-query";
import { QuestionForm } from "@/components/issue/question-form";
import { KeyboardAvoidingView } from "@/components/ui/keyboard-avoiding-view";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { ApiError } from "@/data/api";
import { useQuestionRequest } from "@/data/mutations/question";
import { issueTimelineOptions } from "@/data/queries/issues";
import { questionStatus } from "@/data/question";
import { useIssueRealtime } from "@/data/realtime/use-issue-realtime";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useChatLayout } from "@/lib/use-chat-layout";
import { useIsGuest } from "@/lib/use-is-guest";
import { useT } from "@/lib/i18n";

export default function QuestionRoute() {
  const { id, commentId } = useLocalSearchParams<{ id: string; commentId: string }>();
  const wsId = useWorkspaceStore(s => s.currentWorkspaceId);
  if (!wsId) return <ActivityIndicator />;
  return <QuestionSheet key={`${wsId}:${id}:${commentId}`} wsId={wsId} issueId={id} commentId={commentId} />;
}

function QuestionSheet({ wsId, issueId, commentId }: { wsId: string; issueId: string; commentId: string }) {
  const { t } = useT("issues");
  const guest = useIsGuest();
  const timeline = useQuery(issueTimelineOptions(wsId, issueId));
  useIssueRealtime(issueId);
  const request = useQuestionRequest(wsId, issueId, commentId);
  const entry = timeline.data?.find(row => row.type === "comment" && row.id === commentId && !row.deleted_at);
  const answer = timeline.data?.find(row => row.id === entry?.question_answer_comment_id &&
    !row.deleted_at && row.question_answer?.question_comment_id === commentId)?.question_answer;
  const status = questionStatus(entry ?? {});
  const code = request.error instanceof ApiError ? request.error.status : undefined;
  const error = code === 403 ? t("question.forbidden") : code === 404 ? t("question.unavailable")
    : code === 409 ? t("question.conflict") : request.error ? t("question.failed") : undefined;
  const headerHeight = useHeaderHeight();
  const { keyboardStyle, measureHeader, measureContent, contentRef } = useChatLayout(commentId, headerHeight);
  const scroll = useRef<ScrollView>(null);
  useEffect(() => {
    if (status !== "open" && !request.pending) scroll.current?.scrollTo({ y: 0, animated: false });
  }, [status, request.pending]);
  const body = useRef<View>(null);
  const focused = useRef<Pick<TextInput, "measureLayout"> | null>(null);
  // A keyboard frame can resize the viewport after focus. Keep the input near
  // the top even in split screen, with the rest of the form free to scroll.
  const revealField = () => {
    const field = focused.current;
    if (!field || !body.current) return;
    field.measureLayout(body.current, (_x, y) => {
      if (focused.current === field) scroll.current?.scrollTo({ y: Math.max(0, y - 12), animated: false });
    });
  };
  return (
    <KeyboardAvoidingView className="flex-1" style={keyboardStyle} onLayout={measureHeader}
      behavior={Platform.OS === "ios" ? "padding" : undefined} keyboardVerticalOffset={headerHeight}>
      <View ref={contentRef} className="flex-1" onLayout={Platform.OS === "android" ? measureContent : undefined}>
        <ScrollView ref={scroll} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" onLayout={revealField}>
          <View ref={body} collapsable={false} className="gap-4 px-4 pb-8 pt-3">
            {timeline.isError && (
              <Button variant="outline" onPress={() => void timeline.refetch()}><Text>{t("common:actions.retry")}</Text></Button>
            )}
            {timeline.isPending ? <ActivityIndicator /> : entry?.question && entry.actor_type === "agent" ? (
              <>
                <Text accessibilityLiveRegion="polite" className="text-lg font-semibold">
                  {request.pending ? t("common:states.saving") : t(`question.${status}`)}
                </Text>
                {request.savedWithoutRun && request.savedWithoutRun === entry.question_answer_comment_id && (
                  <Text accessibilityRole="alert">{t("question.saved_without_run")}</Text>
                )}
                <QuestionForm
                  key={request.pending ? "open" : status}
                  question={entry.question}
                  answer={answer}
                  pending={request.pending}
                  error={error}
                  submit={status === "open" && !guest && !timeline.isError ? request.submit : undefined}
                  focus={field => { focused.current = field; revealField(); }}
                />
              </>
            ) : <Text>{t("question.unavailable")}</Text>}
          </View>
        </ScrollView>
      </View>
    </KeyboardAvoidingView>
  );
}
