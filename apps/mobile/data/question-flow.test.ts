// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { TimelineEntry } from "@multica/core/types";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import QuestionRoute from "@/app/(app)/[workspace]/issue/[id]/comment/[commentId]/question";
import { issueKeys } from "./queries/issue-keys";
import { invalidateSessionEpoch } from "./session-epoch";
import { api } from "./api";

vi.hoisted(() => { process.env.EXPO_PUBLIC_API_URL = "https://api.example.test"; });
const host = vi.hoisted(() => ({ id: "q", guest: false, alert: vi.fn(), scroll: vi.fn(), layout: () => {} }));
vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "1" } } }));
vi.mock("expo-secure-store", () => ({ getItemAsync: async () => null }));
vi.mock("expo-router", () => ({ useLocalSearchParams: () => ({ id: "issue", commentId: host.id }) }));
vi.mock("expo-router/react-navigation", () => ({ useHeaderHeight: () => 56 }));
vi.mock("@/data/workspace-store", () => ({ getCurrentSlug: () => "workspace", useWorkspaceStore: () => "ws" }));
vi.mock("@/lib/use-is-guest", () => ({ useIsGuest: () => host.guest }));
vi.mock("@/lib/use-chat-layout", () => ({ useChatLayout: () => ({}) }));
vi.mock("@/lib/use-ws-subscriptions", () => ({ useWSSubscriptions: vi.fn() }));
vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/ui/keyboard-avoiding-view", () => ({ KeyboardAvoidingView: "main" }));
vi.mock("@/components/ui/text", () => ({ Text: ({ children }: { children: ReactNode }) => createElement("span", null, children) }));
vi.mock("@/components/ui/button", () => ({ Button: Press }));
function Press({ children, onPress, disabled, accessibilityState }: {
  children: ReactNode; onPress(): void; disabled: boolean; accessibilityState?: { checked: boolean };
}) {
  return createElement("button", { disabled, onClick: onPress, "aria-checked": accessibilityState?.checked }, children);
}
vi.mock("react-native", () => ({
  Networking: { clearCookies: (done: (cleared: boolean) => void) => done(false) },
  Platform: { OS: "android" }, Alert: { alert: host.alert }, ActivityIndicator: () => null,
  View: ({ children, ref }: { children: ReactNode; ref: React.Ref<HTMLDivElement> }) => createElement("div", { ref }, children),
  Pressable: Press,
  ScrollView: ({ children, ref, onLayout }: { children: ReactNode; ref: React.RefObject<unknown>; onLayout(): void }) => {
    host.layout = onLayout;
    ref.current = { scrollTo: host.scroll };
    return createElement("section", null, children);
  },
  TextInput: ({ value, onChangeText, onFocus, onBlur }: {
    value: string; onChangeText(text: string): void; onFocus(): void; onBlur(): void;
  }) =>
    createElement("input", { value, onFocus, onBlur, onInput: event => onChangeText(event.currentTarget.value), readOnly: true }),
}));

const options = [{ id: "a", label: "All" }, { id: "b", label: "Current" }];
const question = { questions: [
  { id: "scope", title: "Which orders?", type: "single", options, allow_other: false },
  { id: "files", title: "Which files?", type: "multiple", options },
] };
const row = { id: "q", type: "comment", actor_type: "agent", actor_id: "agent", created_at: "now", question };
const closed = { ...row, issue_id: "issue", author_type: "agent", question_answered_at: "now", question_answer_comment_id: "r" };
const answers = [{ question_id: "scope", option_ids: ["b"] }, { question_id: "files", option_ids: ["a", "b"], other: "CSV" }];
const answer = { id: "r", parent_id: "q", issue_id: "issue", author_type: "member",
  question_answer: { question_comment_id: "q", answers, note: "Email me" } };
const receipt = { question: closed, answer, agent_started: false };
const key = issueKeys.timeline("ws", "issue");
const post = vi.fn<() => Promise<Response>>();
let qc: QueryClient;
let root: Root;
let history: unknown[];
const fetchMock = vi.fn(async (_url: string, init: RequestInit) =>
  init.method === "POST" ? post() : Response.json(history));
const render = () => act(async () => root.render(createElement(QueryClientProvider, { client: qc }, createElement(QuestionRoute))));
const buttons = () => Array.from(document.querySelectorAll("button"));
const press = (index: number) => act(async () => buttons()[index].click());
const enter = (index: number, text: string) => act(async () => {
  const field = document.querySelectorAll("input")[index];
  field.value = text;
  field.dispatchEvent(new Event("input", { bubbles: true }));
});
async function shows(text: string) {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(document.body.textContent).toContain(text);
  });
}
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetchMock);
  vi.clearAllMocks();
  host.id = "q";
  host.guest = false;
  history = [row, { ...row, id: "another" }];
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await render();
  await shows("Which orders?");
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  qc.clear();
  vi.unstubAllGlobals();
});

it("posts one structured answer after retry, keeps choices during failure and shows the saved-without-run result", async () => {
  expect(buttons()[4].disabled).toBe(true);
  await press(0);
  await press(1);
  expect(buttons()[0].getAttribute("aria-checked")).toBe("false");
  await press(2);
  await press(3);
  await enter(0, " CSV ");
  await enter(1, "Email me");
  expect(post).not.toHaveBeenCalled();
  post.mockResolvedValueOnce(Response.json({ error: "retry" }, { status: 503 }));
  await press(4);
  await shows("question.failed");
  expect(document.querySelector("input")?.value).toBe(" CSV ");
  const pending = Promise.withResolvers<Response>();
  post.mockReturnValueOnce(pending.promise);
  await act(async () => { buttons()[4].click(); buttons()[4].click(); });
  await shows("common:states.saving");
  expect(post).toHaveBeenCalledTimes(2);
  const writes = fetchMock.mock.calls.filter(([, init]) => init.method === "POST");
  for (const [url, init] of writes) {
    expect(url).toBe("https://api.example.test/api/comments/q/question-answer");
    expect(init.headers).toMatchObject({ "X-Workspace-ID": "ws" });
    expect(JSON.parse(String(init.body))).toEqual({ answers, note: "Email me" });
  }
  history = [closed, { ...answer, type: "comment", actor_type: "member", actor_id: "u", created_at: "later" }];
  pending.resolve(Response.json(receipt));
  await shows("question.saved_without_run");
  expect(document.body.textContent).toContain("CSV");
  expect(buttons().every(button => button.disabled)).toBe(true);
});

it("keeps a stale card closed on a conflict, then accepts a reopen", async () => {
  post.mockResolvedValueOnce(Response.json({ question: closed }, { status: 409 }));
  await press(1);
  history = [closed];
  await press(4);
  await shows("question.answered");
  expect(buttons().every(button => button.disabled)).toBe(true);
  await act(async () => { qc.setQueryData(key, [row]); });
  await shows("question.submit");
  expect(buttons()[4].disabled).toBe(true);
});

it("isolates cards and hides writes for guests", async () => {
  await enter(0, "different");
  host.id = "another";
  await render();
  expect(document.querySelector("input")?.value).toBe("");
  host.guest = true;
  await render();
  expect(document.querySelector("input")).toBeNull();
  expect(buttons().every(button => button.disabled)).toBe(true);
});

it.each([false, true])("handles dismissal after unmount, changed session %s", async changed => {
  const pending = Promise.withResolvers<Response>();
  post.mockReturnValueOnce(pending.promise);
  await press(5);
  await act(async () => host.alert.mock.lastCall![2][1].onPress());
  expect(fetchMock.mock.lastCall![0]).toMatch(/\/comments\/q\/question-dismiss$/);
  await act(async () => root.render(null));
  if (changed) invalidateSessionEpoch();
  pending.resolve(Response.json({ ...closed, question_answer_comment_id: null, question_dismissed: true }));
  await vi.waitFor(() => expect(qc.isMutating()).toBe(0));
  expect(!!qc.getQueryData<TimelineEntry[]>(key)?.[0].question_dismissed).toBe(!changed);
});

it("rejects a mismatched or unreadable success receipt", async () => {
  for (const data of [{}, { ...receipt, answer: { ...answer, parent_id: "other" } }]) {
    post.mockResolvedValueOnce(Response.json(data));
    await expect(api.answerQuestion("ws", "issue", "q", { answers })).rejects.toMatchObject({ status: 0 });
  }
});

it("reveals the focused field again when the keyboard shrinks the sheet", async () => {
  const input = document.querySelector("input")!;
  Object.assign(input, { measureLayout: (_body: unknown, receive: (x: number, y: number) => void) => receive(0, 460) });
  await act(async () => input.focus());
  host.layout();
  expect(host.scroll).toHaveBeenCalledTimes(2);
  expect(host.scroll).toHaveBeenLastCalledWith({ y: 448, animated: false });
  await act(async () => input.blur());
  host.layout();
  expect(host.scroll).toHaveBeenCalledTimes(2);
});
