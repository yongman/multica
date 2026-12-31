import { useIsMutating, useQueryClient } from "@tanstack/react-query";
import type { Comment, TimelineEntry } from "@multica/core/types";
import { api, ApiError } from "../api";
import { issueKeys } from "../queries/issue-keys";
import { questionStatus, type QuestionSubmission } from "../question";
import { CommentSchema } from "../schemas";
import { useSessionMutation } from "../use-session-mutation";
import { appendTimelineEntry, commentToTimelineEntry, replaceCommentTimelineEntry } from "../realtime/issue-ws-updaters";
import { refreshInboxList, refreshInboxUnreadSummary } from "../realtime/inbox-ws-updaters";
import { refreshQuery } from "../realtime/query-refresh";

interface Receipt {
  question: Comment;
  answer?: Comment;
  agent_started?: boolean;
}

export function useQuestionRequest(wsId: string, issueId: string, commentId: string) {
  const qc = useQueryClient();
  const key = issueKeys.timeline(wsId, issueId);
  const mutationKey = [...key, "question", commentId];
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
      if (result.answer) {
        void refreshQuery(qc, issueKeys.activeTasks(wsId, issueId));
        void refreshQuery(qc, issueKeys.tasks(wsId, issueId));
        void refreshQuery(qc, issueKeys.detail(wsId, issueId));
      }
    },
    onError: error => {
      // A 409 can also mean the agent is unavailable. Only a closed question
      // in the response establishes that somebody else already handled it.
      if (!(error instanceof ApiError) || error.status !== 409) return;
      const body = error.body;
      if (!body || typeof body !== "object" || !("question" in body)) return;
      const { data } = CommentSchema.safeParse(body.question);
      if (data?.id === commentId && data.issue_id === issueId && data.question && questionStatus(data) !== "open") {
        apply({ question: data });
      }
    },
    onSettled: () => { void refreshQuery(qc, key); },
  });
  return {
    pending,
    error: request.error,
    savedWithoutRun: request.data?.agent_started === false ? request.data.answer?.id : undefined,
    submit: (submission: QuestionSubmission | "dismiss") => {
      const entry = qc.getQueryData<TimelineEntry[]>(key)?.find(row => row.id === commentId);
      if (!entry?.question || entry.deleted_at || questionStatus(entry) !== "open" || qc.isMutating({ mutationKey })) return;
      request.mutate(submission);
    },
  };
}
