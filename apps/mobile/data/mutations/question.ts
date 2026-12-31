import { useIsMutating, useQueryClient } from "@tanstack/react-query";
import type { Comment, TimelineEntry } from "@multica/core/types";
import { api, ApiError } from "../api";
import { issueKeys } from "../queries/issue-keys";
import { questionStatus, type QuestionSubmission } from "../question";
import { CommentSchema } from "../schemas";
import { questionScope, setQuestionDraft, useQuestionDrafts } from "../stores/question-drafts-store";
import { useSessionMutation } from "../use-session-mutation";
import { appendTimelineEntry, commentToTimelineEntry, replaceCommentTimelineEntry } from "../realtime/issue-ws-updaters";
import { refreshInboxList, refreshInboxUnreadSummary } from "../realtime/inbox-ws-updaters";
import { refreshQuery } from "../realtime/query-refresh";

interface Receipt {
  question: Comment;
  answer?: Comment;
  agent_started?: boolean;
}

// An unavailable agent also returns 409. Only the linked closed comment
// identifies a competing answer or dismissal.
function closedConflict(error: Error | null, issueId: string, commentId: string) {
  if (!(error instanceof ApiError) || error.status !== 409) return;
  const body = error.body;
  if (!body || typeof body !== "object" || !("question" in body)) return;
  const { data } = CommentSchema.safeParse(body.question);
  if (data?.id === commentId && data.issue_id === issueId && data.question && questionStatus(data) !== "open") {
    return data;
  }
}

export function useQuestionRequest(wsId: string, issueId: string, commentId: string) {
  const qc = useQueryClient();
  const key = issueKeys.timeline(wsId, issueId);
  const scope = questionScope(wsId, issueId, commentId);
  const mutationKey = [...key, "question", scope];
  const pending = useIsMutating({ mutationKey }) > 0;
  const apply = ({ question, answer }: Receipt) => {
    replaceCommentTimelineEntry(qc, wsId, issueId, commentToTimelineEntry(question));
    const current = qc.getQueryData<TimelineEntry[]>(key)?.find(row => row.id === commentId);
    if (answer && current?.question_answer_comment_id === answer.id) {
      appendTimelineEntry(qc, wsId, issueId, commentToTimelineEntry(answer));
    }
    void refreshInboxList(qc, wsId);
    void refreshInboxUnreadSummary(qc);
  };
  const request = useSessionMutation<Receipt, Error, QuestionSubmission | "dismiss">({
    mutationKey,
    networkMode: "always",
    mutationFn: submission => submission === "dismiss"
      ? api.dismissQuestion(wsId, issueId, commentId)
      : api.answerQuestion(wsId, issueId, commentId, submission),
    onSuccess: result => {
      apply(result);
      const savedWithoutRun = result.agent_started === false ? result.answer?.id : undefined;
      setQuestionDraft(scope, savedWithoutRun ? { savedWithoutRun } : undefined);
      if (result.answer) {
        void refreshQuery(qc, issueKeys.activeTasks(wsId, issueId));
        void refreshQuery(qc, issueKeys.tasks(wsId, issueId));
        void refreshQuery(qc, issueKeys.detail(wsId, issueId));
      }
    },
    onError: error => {
      const winner = closedConflict(error, issueId, commentId);
      if (winner) {
        apply({ question: winner });
        setQuestionDraft(scope);
      } else {
        const draft = useQuestionDrafts.getState().cards[scope];
        setQuestionDraft(scope, { ...draft, checking: "verifying" });
      }
    },
    onSettled: () => { void refreshQuery(qc, key); },
  });
  const winner = closedConflict(request.error, issueId, commentId);
  return {
    scope,
    pending,
    lostRace: !!winner,
    clearError: request.reset,
    error: winner ? null : request.error,
    submit: (submission: QuestionSubmission | "dismiss") => {
      if (scope !== questionScope(wsId, issueId, commentId)) return;
      const entry = qc.getQueryData<TimelineEntry[]>(key)?.find(row => row.id === commentId);
      if (!entry?.question || entry.deleted_at || questionStatus(entry) !== "open") return;
      const draft = useQuestionDrafts.getState().cards[scope];
      if (draft?.checking || qc.isMutating({ mutationKey })) return;
      setQuestionDraft(scope, { ...draft, checking: "sending" });
      request.mutate(submission);
    },
  };
}
