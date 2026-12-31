// @vitest-environment node
import { expect, it, vi } from "vitest";
import { commentToTimelineEntry } from "./realtime/issue-ws-updaters";
import { CommentSchema, IssueTimelineSchema } from "./schemas";

vi.mock("@/data/api", () => ({}));

const question = {
  questions: [{ id: "scope", type: "single", title: "Which orders?",
    options: [{ id: "all", label: "All" }, { id: "current", label: "Current filter" }] }],
};

it("keeps question state on comment events, including a dismissal", () => {
  const comment = CommentSchema.parse({ id: "q", question, question_dismissed: true, question_answered_at: "now" });
  expect(commentToTimelineEntry(comment)).toMatchObject({ question, question_dismissed: true, question_answered_at: "now" });
});

it("keeps the Markdown copy and adjacent cards when a question or close state is malformed", () => {
  const row = { id: "q", type: "comment", actor_type: "agent", actor_id: "a", created_at: "now", content: "Fallback", question };
  const entries = IssueTimelineSchema.parse([
    { ...row, question_answered_at: 42 },
    { ...row, question: { questions: [...question.questions, ...question.questions] } },
    row,
  ]);
  expect(entries.map(entry => entry.content)).toEqual(["Fallback", "Fallback", "Fallback"]);
  expect(entries.map(entry => entry.question)).toMatchObject([undefined, undefined, question]);
});
