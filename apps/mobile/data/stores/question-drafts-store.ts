import { create } from "zustand";
import { currentSessionEpoch } from "../session-epoch";
import type { QuestionSubmission } from "../question";

// The sheet can unmount during dispatch. Keep only user input and feedback
// here. The timeline owns the question, its status and the accepted answer.
interface QuestionDraft {
  input?: QuestionSubmission;
  checking?: boolean;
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
