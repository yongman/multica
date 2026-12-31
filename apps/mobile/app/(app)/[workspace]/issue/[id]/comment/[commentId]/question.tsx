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
import { answerMatchesQuestion, questionStatus } from "@/data/question";
import { useIssueRealtime } from "@/data/realtime/use-issue-realtime";
import { questionScope, useQuestionDrafts } from "@/data/stores/question-drafts-store";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useChatLayout } from "@/lib/use-chat-layout";
import { Markdown } from "@/lib/markdown";
import { useCurrentMemberRole } from "@/lib/use-is-guest";
import { useT } from "@/lib/i18n";

export default function QuestionRoute() {
  const { id, commentId } = useLocalSearchParams<{ id: string; commentId: string }>();
  const wsId = useWorkspaceStore(s => s.currentWorkspaceId);
  if (!wsId) return <ActivityIndicator />;
  return <QuestionSheet key={questionScope(wsId, id, commentId)} wsId={wsId} issueId={id} commentId={commentId} />;
}

function QuestionSheet({ wsId, issueId, commentId }: { wsId: string; issueId: string; commentId: string }) {
  const { t } = useT("issues");
  const role = useCurrentMemberRole({ requireResolved: true });
  const canAnswer = role === "member" || role === "admin" || role === "owner";
  const timeline = useQuery(issueTimelineOptions(wsId, issueId));
  useIssueRealtime(issueId);
  const request = useQuestionRequest(wsId, issueId, commentId);
  const entry = timeline.data?.find(row => row.type === "comment" && row.id === commentId && !row.deleted_at);
  const draft = useQuestionDrafts(state => state.cards[request.scope]);
  const reply = timeline.data?.find(row => row.type === "comment" && !row.deleted_at &&
    row.id === entry?.question_answer_comment_id && row.parent_id === commentId);
  const answer = reply?.question_answer;
  const mapped = answer && entry?.question && answer.question_comment_id === commentId &&
    answerMatchesQuestion(entry.question, answer) ? answer : undefined;
  const status = questionStatus(entry ?? {});
  const checking = !!draft?.checking;
  const verifying = draft?.checking === "verifying";
  const needsRefresh = timeline.isError || (verifying && !timeline.isFetching);
  const retryRead = needsRefresh && (
    <Button variant="outline" disabled={timeline.isFetching} onPress={() => void timeline.refetch()}>
      <Text>{t("question.refresh")}</Text>
    </Button>
  );
  const { scope, lostRace, clearError } = request;
  useEffect(() => {
    if (lostRace && status === "open" && timeline.isSuccess && timeline.fetchStatus === "idle") clearError();
  }, [lostRace, clearError, status, timeline.isSuccess, timeline.fetchStatus]);
  const code = request.error instanceof ApiError ? request.error.status : undefined;
  const error = code === 403 ? t("question.forbidden") : code === 404 ? t("question.unavailable")
    : code === 409 ? t("question.conflict") : request.error ? t("question.failed") : undefined;
  const title = checking
    ? error ?? t(verifying ? "question.failed" : "common:states.saving")
    : t(`question.${status}`);
  const headerHeight = useHeaderHeight();
  const { keyboardStyle, measureHeader, measureContent, contentRef } = useChatLayout(commentId, headerHeight);
  const scroll = useRef<ScrollView>(null);
  useEffect(() => {
    if ((status !== "open" && !checking) || (verifying && needsRefresh)) {
      scroll.current?.scrollTo({ y: 0, animated: false });
    }
  }, [status, checking, verifying, needsRefresh]);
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
            {timeline.isPending ? <ActivityIndicator /> : entry?.question && entry.actor_type === "agent" ? (
              <>
                <Text accessibilityLiveRegion="polite" className="text-lg font-semibold">
                  {title}
                </Text>
                {retryRead}
                {lostRace && status !== "open" && (
                  <Text accessibilityRole="alert">{t("question.already_handled")}</Text>
                )}
                {draft?.savedWithoutRun && draft.savedWithoutRun === entry.question_answer_comment_id && (
                  <Text accessibilityRole="alert">{t("question.saved_without_run")}</Text>
                )}
                <QuestionForm
                  scope={scope}
                  question={entry.question}
                  attachments={entry.attachments}
                  answer={checking ? undefined : mapped}
                  pending={request.pending || checking}
                  error={checking ? undefined : error}
                  submit={canAnswer && (checking || (status === "open" && !timeline.isError)) ? request.submit : undefined}
                  focus={field => { focused.current = field; revealField(); }}
                />
                {!checking && !mapped && reply?.content && <Markdown content={reply.content} attachments={reply.attachments} />}
              </>
            ) : (
              <>
                <Text>{t("question.unavailable")}</Text>
                {retryRead}
              </>
            )}
          </View>
        </ScrollView>
      </View>
    </KeyboardAvoidingView>
  );
}
