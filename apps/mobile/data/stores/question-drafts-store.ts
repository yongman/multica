import type { TimelineEntry } from "@multica/core/types";
import { create } from "zustand";
import { currentSessionEpoch, sessionEpochChanged } from "../session-epoch";
import { questionStatus, type QuestionSubmission } from "../question";

// The sheet can unmount during dispatch. Keep only user input and feedback
// here. The timeline owns the question, its status and the accepted answer.
interface QuestionDraft {
  input?: QuestionSubmission;
  checking?: "sending" | "verifying";
  savedWithoutRun?: string;
}

export function questionScope(wsId: string, issueId: string, commentId: string) {
  return JSON.stringify([currentSessionEpoch(), wsId, issueId, commentId]);
}

export const useQuestionDrafts = create<{ cards: Record<string, QuestionDraft> }>(() => ({ cards: {} }));

export function setQuestionDraft(scope: string, draft?: QuestionDraft) {
  useQuestionDrafts.setState(state => {
    const cards = { ...state.cards };
    if (draft) cards[scope] = draft;
    else delete cards[scope];
    return { cards };
  });
}

export function editQuestionDraft(scope: string, input: QuestionSubmission) {
  const current = useQuestionDrafts.getState().cards[scope];
  if (!current?.checking && !current?.savedWithoutRun) setQuestionDraft(scope, { input });
}

export function reconcileQuestion(
  wsId: string,
  issueId: string,
  entry: TimelineEntry,
  atReadStart?: Record<string, QuestionDraft>,
) {
  if (!entry.question || entry.type !== "comment" || entry.actor_type !== "agent") return;
  const scope = questionScope(wsId, issueId, entry.id);
  const draft = useQuestionDrafts.getState().cards[scope];
  if (!draft || draft.checking === "sending") return;
  // Each rejection creates a new immutable draft. An earlier read or a
  // partial cache patch cannot confirm this particular write.
  if (draft.checking && draft !== atReadStart?.[scope]) return;
  if (draft.savedWithoutRun && atReadStart && draft !== atReadStart[scope]) return;
  if (!entry.deleted_at && draft.savedWithoutRun && draft.savedWithoutRun === entry.question_answer_comment_id) return;
  if (entry.deleted_at || questionStatus(entry) !== "open" || draft.savedWithoutRun) {
    setQuestionDraft(scope);
  } else if (draft.checking) {
    setQuestionDraft(scope, draft.input ? { input: draft.input } : undefined);
  }
}

export function captureQuestionRead(wsId: string, issueId: string, signal: AbortSignal) {
  const epoch = currentSessionEpoch();
  const { cards } = useQuestionDrafts.getState();
  return (entries: TimelineEntry[]) => {
    if (signal.aborted || sessionEpochChanged(epoch)) return;
    for (const entry of entries) {
      reconcileQuestion(wsId, issueId, entry, cards);
    }
  };
}
