// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { TimelineEntry } from "@multica/core/types";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import QuestionRoute from "@/app/(app)/[workspace]/issue/[id]/comment/[commentId]/question";
import { useQuestionDrafts } from "./stores/question-drafts-store";
import { issueKeys } from "./queries/issue-keys";
import { invalidateSessionEpoch } from "./session-epoch";
import { api } from "./api";

vi.hoisted(() => { process.env.EXPO_PUBLIC_API_URL = "https://api.example.test"; });
const host = vi.hoisted(() => ({ id: "q", guest: false, alert: vi.fn(), scroll: vi.fn(), layout: () => {} }));
vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "1" } } }));
vi.mock("expo-secure-store", () => ({ getItemAsync: async () => null }));
vi.mock("expo-router", () => ({ useLocalSearchParams: () => ({ id: "issue", commentId: host.id }) }));
vi.mock("expo-router/react-navigation", () => ({ useHeaderHeight: () => 56 }));
vi.mock("@/data/auth-store", () => ({ useAuthStore: () => "guest-user" }));
vi.mock("@/data/workspace-store", () => ({ getCurrentSlug: () => "workspace", useWorkspaceStore: () => "ws" }));
vi.mock("@/lib/use-is-guest", () => ({ useCurrentMemberRole: () => host.guest ? "guest" : "member" }));
vi.mock("@/lib/use-chat-layout", () => ({ useChatLayout: () => ({}) }));
vi.mock("@/lib/use-ws-subscriptions", () => ({ useWSSubscriptions: vi.fn() }));
vi.mock("@/lib/markdown", () => ({ Markdown: ({ content }: { content: string }) => createElement("p", null, content) }));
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
  useQuestionDrafts.setState({ cards: {} });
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

const savedHistory = [
  { ...closed, revision: 2 },
  { ...answer, type: "comment", actor_type: "member", actor_id: "u", created_at: "later", revision: 1 },
];

it("retains the draft after interim closure, 503 withdrawal and delayed reconciliation", async () => {
  const write = Promise.withResolvers<Response>();
  const afterWithdrawal = Promise.withResolvers<Response>();
  post.mockReturnValueOnce(write.promise);
  await press(1);
  await press(2);
  await press(3);
  await enter(0, "CSV");
  await enter(1, "Email me");
  await press(4);
  await shows("common:states.saving");
  history = savedHistory;
  await act(async () => { await qc.refetchQueries({ queryKey: key }); });
  expect(qc.getQueryData<TimelineEntry[]>(key)?.find(entry => entry.id === "q")?.question_answer_comment_id).toBe("r");
  fetchMock.mockReturnValueOnce(afterWithdrawal.promise);
  write.resolve(Response.json({ error: "withdrawn" }, { status: 503 }));
  await vi.waitFor(() => expect(qc.isFetching({ queryKey: key })).toBe(1));
  // Allow any queued React updates to render while the next GET is held.
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  const duringRefresh = document.body.textContent;
  history = [{ ...row, revision: 3 }];
  afterWithdrawal.resolve(Response.json(history));
  await shows("question.submit");
  expect.soft(duringRefresh).not.toContain("question.answered");
  expect.soft(duringRefresh).toContain("question.failed");
  expect.soft(buttons()[1].getAttribute("aria-checked")).toBe("true");
  expect.soft(buttons()[2].getAttribute("aria-checked")).toBe("true");
  expect.soft(buttons()[3].getAttribute("aria-checked")).toBe("true");
  expect.soft(Array.from(document.querySelectorAll("input"), input => input.value)).toEqual(["CSV", "Email me"]);
  expect.soft(buttons()[4].disabled).toBe(false);
  expect(post).toHaveBeenCalledTimes(1);
});

it("reports saved without run if the sheet closes before the 201 arrives", async () => {
  const write = Promise.withResolvers<Response>();
  post.mockReturnValueOnce(write.promise);
  await press(1);
  await press(2);
  await press(3);
  await enter(0, "CSV");
  await enter(1, "Email me");
  await press(4);
  await shows("common:states.saving");
  await act(async () => root.render(null));
  history = savedHistory;
  write.resolve(Response.json(receipt, { status: 201 }));
  await vi.waitFor(() => expect(qc.isMutating()).toBe(0));
  expect(qc.getQueryData<TimelineEntry[]>(key)?.find(entry => entry.id === "q")?.question_answer_comment_id).toBe("r");
  await render();
  await shows("question.answered");
  expect(post).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).toContain("question.saved_without_run");
  expect(buttons().every(button => button.disabled)).toBe(true);
  await act(async () => root.render(null));
  invalidateSessionEpoch();
  await render();
  await shows("question.answered");
  expect(document.body.textContent).not.toContain("question.saved_without_run");
});

it("distinguishes a lost race from a successful submission in the closed form", async () => {
  await press(0);
  history = savedHistory;
  post.mockResolvedValueOnce(Response.json({ question: closed }, { status: 409 }));
  await press(4);
  await shows("question.answered");
  expect(buttons()[1].getAttribute("aria-checked")).toBe("true");
  expect(buttons().every(button => button.disabled)).toBe(true);
  expect(document.body.textContent).toContain("question.already_handled");
  await act(async () => root.render(null));
  await render();
  await shows("question.answered");
  expect(document.body.textContent).not.toContain("question.already_handled");
});

it("removes old conflict feedback after a subsequent confirmed reopen", async () => {
  await press(0);
  history = savedHistory;
  post.mockResolvedValueOnce(Response.json({ question: closed }, { status: 409 }));
  await press(4);
  await shows("question.answered");
  history = [{ ...row, revision: 3 }];
  await act(async () => { await qc.refetchQueries({ queryKey: key }); });
  await shows("question.submit");
  expect(document.body.textContent).not.toContain("question.conflict");
  expect(document.body.textContent).not.toContain("question.already_handled");
});

it.each([[403, "forbidden"], [404, "unavailable"], [409, "conflict"], [503, "failed"]] as const)(
  "simple HTTP %s on an open card keeps a retryable draft and shows the status", async (status, label) => {
    await press(1);
    await enter(0, "CSV");
    await enter(1, "Email me");
    post.mockResolvedValueOnce(new Response("request refused", { status }));
    await press(4);
    await shows(`question.${label}`);
    expect(buttons()[1].getAttribute("aria-checked")).toBe("true");
    expect(Array.from(document.querySelectorAll("input"), input => input.value)).toEqual(["CSV", "Email me"]);
    expect(document.body.textContent).not.toContain("question.answered");
    if (status === 503) expect(buttons()[4].disabled).toBe(false);
    expect(post).toHaveBeenCalledTimes(1);
  },
);

it("a note alone is sufficient and explicitly closes all skipped items", async () => {
  await enter(1, "  My note  ");
  await shows("question.partial");
  post.mockResolvedValueOnce(Response.json({ error: "unavailable" }, { status: 409 }));
  await press(4);
  await shows("question.conflict");
  const write = fetchMock.mock.calls.find(([, init]) => init.method === "POST");
  expect(JSON.parse(String(write?.[1].body))).toEqual({ answers: [], note: "My note" });
});

it("confirmation exposes a cancel action and a missing dismissal route keeps the draft", async () => {
  await press(0);
  await press(5);
  expect(post).not.toHaveBeenCalled();
  expect(host.alert.mock.lastCall![2][0].style).toBe("cancel");
  expect(host.alert.mock.lastCall![2][1].style).toBe("destructive");
  post.mockResolvedValueOnce(new Response("404 page not found", { status: 404 }));
  await act(async () => host.alert.mock.lastCall![2][1].onPress());
  await shows("question.unavailable");
  expect(buttons()[0].getAttribute("aria-checked")).toBe("true");
  expect(post).toHaveBeenCalledTimes(1);
});

it.each([
  { question_id: "scope", option_ids: ["unrecognized"] },
  { question_id: "unknown", option_ids: ["a"] },
  { question_id: "scope", option_ids: ["a", "b"] },
])("rejects an invalid receipt and keeps the historical Markdown for $question_id", async unknown => {
  const invalid = { ...answer, question_answer: { question_comment_id: row.id, answers: [unknown] } };
  post.mockResolvedValueOnce(Response.json({ question: closed, answer: invalid, agent_started: true }, { status: 201 }));
  await expect(api.answerQuestion("ws", "issue", "q", { answers })).rejects.toMatchObject({ status: 0 });
  history = [closed, { ...savedHistory[1], ...invalid, content: "Historical export choice" }];
  await act(async () => { await qc.refetchQueries({ queryKey: key }); });
  await shows("question.answered");
  expect(document.querySelector("p")?.textContent).toBe("Historical export choice");
  expect(document.body.textContent).not.toContain("question.skipped");
  expect(buttons().every(button => button.disabled)).toBe(true);
});

it.each(["guest", "unknown", "failed"])("requires resolved membership before allowing writes (%s)", async outcome => {
  await act(async () => root.render(null));
  const roleModule = await import("@/lib/use-is-guest");
  const realRole = await vi.importActual<typeof roleModule>("@/lib/use-is-guest");
  const role = vi.spyOn(roleModule, "useCurrentMemberRole").mockImplementation(realRole.useCurrentMemberRole);
  const members = Promise.withResolvers<Awaited<ReturnType<typeof api.listMembers>>>();
  const list = vi.spyOn(api, "listMembers").mockReturnValueOnce(members.promise);
  try {
    await render();
    await shows("Which orders?");
    expect(list).toHaveBeenCalledTimes(1);
    const whileLoading = buttons().filter(button => !button.disabled).length;
    const { MemberListSchema } = await import("./schemas");
    if (outcome === "failed") members.reject(new Error("offline"));
    else members.resolve(MemberListSchema.parse([{ id: "m", user_id: "guest-user", role: outcome }]));
    await vi.waitFor(async () => {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
      expect(qc.isFetching({ queryKey: ["members", "ws"] })).toBe(0);
      expect(buttons().every(button => button.disabled)).toBe(true);
    });
    expect(post).not.toHaveBeenCalled();
    expect(whileLoading).toBe(0);
  } finally {
    await act(async () => root.render(null));
    list.mockRestore();
    role.mockRestore();
  }
});

it("restores the original draft across navigation while a rejected write is being reconciled", async () => {
  const write = Promise.withResolvers<Response>();
  post.mockReturnValueOnce(write.promise);
  await press(1);
  await enter(0, "CSV");
  await enter(1, "For billing");
  await press(4);
  await shows("common:states.saving");
  await act(async () => root.render(null));
  write.resolve(Response.json({ error: "withdrawn" }, { status: 503 }));
  await vi.waitFor(() => expect(qc.isMutating()).toBe(0));
  await render();
  await shows("question.submit");
  expect(buttons()[1].getAttribute("aria-checked")).toBe("true");
  expect(Array.from(document.querySelectorAll("input"), input => input.value)).toEqual(["CSV", "For billing"]);
  await act(async () => root.render(null));
  invalidateSessionEpoch();
  await render();
  await shows("question.submit");
  expect(buttons()[4].disabled).toBe(true);
});

it("includes the agent's introduction when opened directly", async () => {
  const text = "Include only orders with consent.";
  await act(async () => { qc.setQueryData(key, [{ ...row, question: { ...question, text } }]); });
  await shows(text);
  expect(document.querySelector("p")?.textContent).toBe(text);
});
