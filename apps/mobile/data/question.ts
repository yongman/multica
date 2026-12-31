import type { AgentQuestion, AgentQuestionAnswer, AgentQuestionFields, AgentQuestionAnswerItem } from "@multica/core/types";
import { z } from "zod";

const id = z.string().min(1);
const uniqueIds = (items: { id: string }[]) => new Set(items.map(item => item.id)).size === items.length;
const option = z.object({
  id,
  label: z.string().min(1),
  description: z.string().optional(),
  recommended: z.boolean().optional(),
});
const item = z.object({
  id,
  title: z.string().min(1),
  description: z.string().optional(),
  type: z.enum(["single", "multiple"]),
  options: z.array(option).min(2).refine(uniqueIds),
  allow_other: z.boolean().default(true),
});
const fields = z.object({
  question: z.object({
    text: z.string().optional(),
    questions: z.array(item).min(1).refine(uniqueIds),
  }).nullish(),
  question_answer: z.object({
    question_comment_id: id,
    answers: z.array(z.object({ question_id: id, option_ids: z.array(id), other: z.string().optional() })),
    note: z.string().optional(),
    annotations: z.array(z.object({ quote: z.string(), note: z.string() })).optional(),
  }).nullish(),
  question_answered_at: id.nullish(),
  question_answer_comment_id: id.nullish(),
  question_dismissed: z.boolean().optional(),
});

// History and WS comments both carry the server's Markdown copy. Fall back to
// that copy for the entire card if even its close state is unreadable.
export function questionFields(source: unknown): AgentQuestionFields {
  const parsed = fields.safeParse(source);
  return parsed.success ? parsed.data : {
    question: undefined, question_answer: undefined, question_dismissed: undefined,
    question_answered_at: undefined, question_answer_comment_id: undefined,
  };
}

export function questionStatus(entry: AgentQuestionFields) {
  if (entry.question_dismissed) return "dismissed";
  if (entry.question_answered_at || entry.question_answer_comment_id) return "answered";
  return "open";
}

export type QuestionSubmission = { answers: AgentQuestionAnswerItem[]; note?: string };

// Validate the links, too. An unknown option must not be shown as a skipped
// question. A note-only answer legitimately has an empty answers array.
export function answerMatchesQuestion(question: AgentQuestion, answer: AgentQuestionAnswer) {
  if (answer.annotations?.some(({ quote, note }) => !quote.trim() || !note.trim())) return false;
  if (!answer.answers.length && !answer.note?.trim() && !answer.annotations?.length) return false;
  const seen = new Set<string>();
  return answer.answers.every(({ question_id, option_ids, other }) => {
    const item = question.questions.find(q => q.id === question_id);
    if (!item || seen.has(question_id)) return false;
    seen.add(question_id);
    const written = !!other?.trim();
    const count = option_ids.length + Number(written);
    if (!count || (item.type === "single" && count !== 1) || (written && !item.allow_other)) return false;
    return new Set(option_ids).size === option_ids.length &&
      option_ids.every(id => item.options.some(option => option.id === id));
  });
}
