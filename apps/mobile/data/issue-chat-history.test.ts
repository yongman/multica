// @vitest-environment happy-dom
// React mounts the actual tab and both composers. Host controls and I/O are synthetic.
import { host } from "./direct-chat-test-host";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import IssueChat from "@/app/(app)/[workspace]/issue/[id]/chat";
import ChatSessions from "@/app/(app)/[workspace]/chat-sessions";
import ChatTab from "@/app/(app)/[workspace]/(tabs)/chat";
import { useChatDraftsStore } from "@/data/stores/chat-drafts-store";
import { useChatSessionPickerStore } from "@/data/stores/chat-session-picker-store";
import { useMentionDraftStore } from "@/data/stores/mention-draft-store";
import { useChatSessionsRealtime } from "@/data/realtime/use-chat-sessions-realtime";
import { useChatUnreadMessageCount } from "@/lib/unread-counts";
import { chatKeys } from "@/data/queries/chat";
import { issueKeys } from "@/data/queries/issues";
import { agentListOptions } from "@/data/queries/agents";
import { memberListOptions } from "@/data/queries/members";
import type { ChatMessage, ChatPendingTask } from "@multica/core/types";
import { useWorkspaceStore } from "@/data/workspace-store";

const fixture = {
  calls: [] as { workspace: string | null; content: string; submission_id?: string }[],
  nextSend: vi.fn(),
  createSession: vi.fn(),
  listSessions: vi.fn(),
  fetchMessages: vi.fn(),
  fetchPending: vi.fn(),
  read: vi.fn(),
};

vi.mock("@/components/ui/actor-avatar", () => ({ ActorAvatar: () => null }));
vi.mock("@/components/chat/chat-message-list", () => ({
  ChatMessageList: ({ messages, pendingTask, agent }: { messages: ChatMessage[]; pendingTask?: ChatPendingTask; agent?: { id: string } }) =>
    createElement("output", { "data-agent": agent?.id }, JSON.stringify({
      ids: messages.map(m => m.id),
      pending: pendingTask?.task_id ?? null,
    })),
}));
vi.mock("@/data/realtime/realtime-provider", () => ({ useWSClient: () => socket }));

type Listener = (payload: unknown) => void;
const listeners = new Map<string, Set<Listener>>();
const socket = {
  on(event: string, callback: Listener) {
    const group = listeners.get(event) ?? new Set<Listener>();
    listeners.set(event, group);
    group.add(callback);
    return () => group.delete(callback);
  },
  onReconnect: () => () => {},
};
const sideSession = {
  id: "side", workspace_id: "test", creator_id: "owner", agent_id: "b",
  status: "active", title: "OPS7-0042",
};
const issueLink = `[OPS7-0042](mention://issue/${host.issueId})`;
const firstMessage = { id: "msg", role: "user", chat_session_id: "side", content: `${issueLink}\n\nWhy?` };
const answer = { id: "reply", role: "assistant", chat_session_id: "side", content: "Because" };
const drafts = useChatDraftsStore;
const mentions = useMentionDraftStore;
const picker = useChatSessionPickerStore;
let root: Root;
let client: QueryClient;
let created: boolean;
let answered: boolean;
let accepted: boolean;
let hasPinnedSession: boolean;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.calls = [];
  notifyManager.setScheduler(queueMicrotask);
  created = false;
  answered = false;
  accepted = false;
  fixture.read.mockReset();
  fixture.fetchMessages.mockReset();
  fixture.fetchPending.mockReset();
  hasPinnedSession = false;
  fixture.nextSend.mockReset();
  fixture.createSession.mockReset().mockResolvedValue(sideSession);
  fixture.listSessions.mockReset();
  host.params = undefined;
  host.replace.mockReset();
  host.typeText.mockReset();
  host.pickAgent.mockReset();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === "/api/chat/sessions" && init.method === "POST") {
      const session = await fixture.createSession(JSON.parse(String(init.body)));
      created = true;
      return Response.json(session);
    }
    if (path === "/api/chat/sessions") {
      const response = fixture.listSessions(new Headers(init.headers).get("X-Workspace-ID"));
      if (response) return response;
      const unread = answered && !fixture.read.mock.calls.length;
      const side = { ...sideSession, has_unread: unread, unread_count: unread ? 1 : 0 };
      const sessions = created ? [side] : [];
      if (hasPinnedSession) {
        sessions.unshift({ ...sideSession, id: "other", title: "Pinned", agent_id: "a", has_unread: false, unread_count: 0 });
      }
      return Response.json(sessions);
    }
    if (path === "/api/chat/sessions/other/messages") return Response.json([]);
    if (path === "/api/chat/sessions/other/pending-task") return Response.json({});
    if (path === "/api/chat/sessions/side/messages" && init.method === "POST") {
      const body = JSON.parse(String(init.body));
      fixture.calls.push({ workspace: new Headers(init.headers).get("X-Workspace-ID"), ...body });
      await fixture.nextSend();
      accepted = true;
      return Response.json({ message_id: "msg", task_id: "task", supports_queue: true });
    }
    if (path === "/api/chat/sessions/side/messages") {
      await fixture.fetchMessages(new Headers(init.headers).get("X-Workspace-ID"));
      const rows = accepted ? [{ ...firstMessage, content: fixture.calls[0].content }] : [];
      if (answered) rows.push(answer);
      return Response.json(rows);
    }
    if (path === "/api/chat/sessions/side/pending-task") {
      await fixture.fetchPending(new Headers(init.headers).get("X-Workspace-ID"));
      return Response.json(accepted && !answered ? { task_id: "task", status: "running", supports_queue: true } : {});
    }
    if (path === "/api/chat/sessions/side/read") {
      fixture.read(displayedChat());
      return Response.json({});
    }
    throw Error(`Unexpected request ${path}`);
  });
  picker.getState().reset();
  drafts.setState(drafts.getInitialState());
  mentions.setState(mentions.getInitialState());
  useWorkspaceStore.setState({ currentWorkspaceId: "test", currentWorkspaceSlug: "test" });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000, gcTime: 600_000 } } });
  client.setQueryData(issueKeys.detail("test", host.issueId), {
    id: host.issueId, workspace_id: "test", identifier: "OPS7-0042",
  });
  client.setQueryData([...memberListOptions("test").queryKey], [{ user_id: "owner", role: "member" }]);
  client.setQueryData([...agentListOptions("test").queryKey], ["a", "b"].map(id => ({
    id, name: id === "a" ? "Planner" : "Designer", runtime_id: "runtime", owner_id: "owner",
  })));
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  notifyManager.setScheduler(defaultScheduler);
  listeners.clear();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

type Screen = "issue" | "back" | "history" | "picker";
function Workspace({ screen }: { screen: Screen }) {
  useChatSessionsRealtime();
  useChatUnreadMessageCount("test");
  if (screen === "picker") return createElement(ChatSessions);
  if (screen === "issue") return createElement(IssueChat);
  if (screen === "history") return createElement(ChatTab);
  return null;
}

async function renderScreen(screen: Screen) {
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(Workspace, { screen }))));
}

function expectSettled() {
  expect(client.isFetching()).toBe(0);
  expect(client.getQueryCache().getAll().filter(query => query.state.error)).toEqual([]);
}

async function press(label: string) {
  const button = document.getElementById(`composer.${label}`) as HTMLButtonElement;
  expect(button?.disabled).toBe(false);
  await act(async () => button.click());
}

async function submitOpeningMessage() {
  await renderScreen("issue");
  await act(async () => host.pickAgent({ id: "b" }));
  await press("message");
  await act(async () => host.typeText("Why?"));
  await press("send");
}

async function startChat() {
  await submitOpeningMessage();
  expectSettled();
  expect(fixture.calls[0]).toMatchObject({ workspace: "test", content: firstMessage.content });
  expect(client.getQueryData(chatKeys.sessions("test"))).toContainEqual(expect.objectContaining(sideSession));
}

async function receiveReply() {
  answered = true;
  await act(async () => {
    for (const event of ["chat:done", "task:completed"]) {
      for (const callback of [...(listeners.get(event) ?? [])]) {
        callback({
          chat_session_id: "side", task_id: "task", message_id: "reply",
          content: answer.content, created_at: "2026-01-01T00:00:00Z",
        });
      }
    }
  });
  expectSettled();
}

function displayedChat() {
  return JSON.parse(document.querySelector("output")!.textContent!);
}

it("shows the completed reply when the issue chat stays open", async () => {
  await startChat();
  await receiveReply();
  expect(displayedChat()).toEqual({ ids: ["msg", "reply"], pending: null });
  expect(fixture.read).toHaveBeenCalledExactlyOnceWith(displayedChat());
});

async function reopenInChat() {
  await renderScreen("history");
  if (hasPinnedSession) {
    expect(picker.getState().activeSessionId).toBe("other");
    await act(async () => picker.getState().requestSelect("side"));
  }
  expectSettled();
  expect(picker.getState().activeSessionId).toBe("side");
}

it.each([false, true])("shows a reply completed after Back in Chat (manual selection=%s)", async manual => {
  hasPinnedSession = manual;
  await startChat();
  expect(displayedChat()).toEqual({ ids: ["msg"], pending: "task" });
  await renderScreen("back");
  await receiveReply();
  expect(fixture.read).not.toHaveBeenCalled();
  await reopenInChat();
  expect(displayedChat()).toEqual({ ids: ["msg", "reply"], pending: null });
  expect(fixture.read).toHaveBeenCalledExactlyOnceWith(displayedChat());
});

it.each(["fetchMessages", "fetchPending"] as const)("keeps a reply unread when %s fails until retry", async query => {
  await startChat();
  await renderScreen("back");
  await receiveReply();
  fixture[query].mockRejectedValueOnce(Error("offline"));
  await renderScreen("history");
  expect(fixture.read).not.toHaveBeenCalled();
  const retry = Array.from(document.querySelectorAll("button")).find(button => button.textContent === "projects:chat.refresh");
  expect(retry).toBeDefined();
  await act(async () => retry!.click());
  expectSettled();
  expect(fixture.read).toHaveBeenCalledExactlyOnceWith({ ids: ["msg", "reply"], pending: null });
});

it("waits for the current transcript even when an older reply is cached", async () => {
  await startChat();
  await renderScreen("back");
  client.setQueryData(chatKeys.messages("side"), [{ ...answer, id: "older" }, firstMessage]);
  await receiveReply();
  let finish!: () => void;
  fixture.fetchMessages.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  await renderScreen("history");
  expect(fixture.read).not.toHaveBeenCalled();
  await act(async () => finish());
  expectSettled();
  expect(fixture.read).toHaveBeenCalledExactlyOnceWith({ ids: ["msg", "reply"], pending: null });
});

it.each([false, true])("retains the issue reference when retrying from history (manual selection=%s)", async manual => {
  hasPinnedSession = manual;
  fixture.nextSend.mockRejectedValueOnce(Error("synthetic first message failure"));
  await startChat();
  expect(accepted).toBe(false);
  await renderScreen("back");
  await reopenInChat();
  if (!document.getElementById("composer.send")) await press("message");
  await press("send");
  expectSettled();
  expect(accepted).toBe(true);
  expect(fixture.createSession).toHaveBeenCalledTimes(1);
  expect(fixture.calls[0].submission_id).toMatch(/^[\da-f-]{36}$/i);
  expect(fixture.calls[1]).toEqual(fixture.calls[0]);
  await receiveReply();
  await press("message");
  await act(async () => host.typeText("More detail"));
  await press("send");
  expect(fixture.calls[2].content).toBe("More detail");
  expect(fixture.calls[2].submission_id).toBeUndefined();
});

async function leaveDuringSend() {
  let rejectSend!: (reason: Error) => void;
  fixture.nextSend.mockReturnValueOnce(new Promise<void>((_, reject) => { rejectSend = reject; }));
  await startChat();
  expect(displayedChat().ids[0]).toMatch(/^optimistic-/);
  await renderScreen("back");
  return () => act(async () => rejectSend(Error("lost response")));
}

it.each([false, true])("keeps a completed reply when the POST times out after reopen (manual=%s)", async manual => {
  hasPinnedSession = manual;
  const loseResponse = await leaveDuringSend();
  accepted = true;
  await receiveReply();
  await reopenInChat();
  const completed = { ids: ["msg", "reply"], pending: null };
  expect(displayedChat()).toEqual(completed);
  expect(fixture.read).toHaveBeenCalledExactlyOnceWith(completed);
  await loseResponse();
  expect(displayedChat()).toEqual(completed);
  expect(drafts.getState().pendingIssues.side).toBeUndefined();
  expect(drafts.getState().drafts).toEqual({});
  await press("message");
  expect((document.getElementById("composer.send") as HTMLButtonElement).disabled).toBe(true);
  expect(fixture.calls).toHaveLength(1);
});

it("checks both details in the original workspace even if the reply event was missed", async () => {
  const loseResponse = await leaveDuringSend();
  await reopenInChat();
  accepted = true;
  answered = true;
  await loseResponse();
  expect(fixture.fetchMessages).toHaveBeenCalledWith("test");
  expect(fixture.fetchPending).toHaveBeenCalledWith("test");
  expect(displayedChat()).toEqual({ ids: ["msg", "reply"], pending: null });
  expect(drafts.getState().drafts).toEqual({});
});

it.each([false, true])("clears only the restored draft after a failed reconciliation and refresh (edited=%s)", async edited => {
  const loseResponse = await leaveDuringSend();
  await reopenInChat();
  accepted = true;
  fixture.fetchMessages.mockRejectedValueOnce(Error("offline"));
  fixture.fetchPending.mockRejectedValueOnce(Error("offline"));
  await loseResponse();
  const scope = drafts.getState().directScopes.side;
  expect(drafts.getState().drafts[scope]).toBe("Why?");
  if (edited) {
    await press("message");
    await act(async () => host.typeText("New question"));
  }
  const retry = Array.from(document.querySelectorAll("button")).find(button => button.textContent === "projects:chat.refresh");
  await act(async () => retry!.click());
  expectSettled();
  expect(displayedChat()).toEqual({ ids: ["msg"], pending: "task" });
  expect(drafts.getState().drafts[scope]).toBe(edited ? "New question" : undefined);
  expect(drafts.getState().pendingIssues.side).toBeUndefined();
  expect(fixture.calls).toHaveLength(1);
});

it("uses a new submission id when the user edits the failed opening message", async () => {
  fixture.nextSend.mockRejectedValueOnce(Error("offline"));
  await startChat();
  await act(async () => host.typeText("Edited question"));
  await press("send");
  expect(fixture.calls[1].content).toBe(`${issueLink}\n\nEdited question`);
  expect(fixture.calls[1].submission_id).not.toBe(fixture.calls[0].submission_id);
});

it("ignores a late failure in another workspace", async () => {
  const loseResponse = await leaveDuringSend();
  await act(async () => useWorkspaceStore.getState().setCurrentWorkspace("other", "other"));
  await loseResponse();
  expect(fixture.fetchMessages).not.toHaveBeenCalled();
  expect(fixture.fetchPending).not.toHaveBeenCalled();
  expect(drafts.getState().drafts).toEqual({});
});

it("recognizes an accepted first message when its POST response was lost", async () => {
  fixture.nextSend.mockRejectedValueOnce(Error("lost response"));
  await startChat();
  await renderScreen("back");
  accepted = true;
  await receiveReply();
  await reopenInChat();
  if (!document.getElementById("composer.send")) await press("message");
  await act(async () => host.typeText("Follow up"));
  await press("send");
  expect(fixture.calls[1].content).toBe("Follow up");
});

it("keeps an issue reference for a session created after Back", async () => {
  let finish!: (session: typeof sideSession) => void;
  fixture.createSession.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await submitOpeningMessage();
  expect(fixture.createSession).toHaveBeenCalledTimes(1);
  await renderScreen("back");
  await act(async () => finish(sideSession));
  expectSettled();
  expect(fixture.calls).toEqual([]);
  await reopenInChat();
  await press("message");
  await act(async () => host.typeText("Follow up"));
  await press("send");
  expectSettled();
  expect(fixture.calls[0].content).toBe(`${issueLink}\n\nFollow up`);
});

async function openPicker() {
  host.params = { workspace: "test", issueId: host.issueId };
  await renderScreen("picker");
}

async function clickRow(label: string) {
  const button = [...document.querySelectorAll("button")].find(row => row.textContent?.includes(label));
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}

async function chooseChat(label: string, sessionId?: string) {
  await clickRow(label);
  const params = { workspace: "test", id: host.issueId, ...(sessionId && { sessionId }) };
  expect(host.replace).toHaveBeenLastCalledWith({ pathname: "/[workspace]/issue/[id]/chat", params });
  host.params = params;
  await renderScreen("issue");
  expectSettled();
}

it("retries a failed list, distinguishes empty chats, and creates only on explicit send", async () => {
  fixture.listSessions.mockReturnValueOnce(new Response(null, { status: 503 }));
  await openPicker();
  expect(document.body.textContent).toContain("sessions.load_error");
  expect(document.body.textContent).not.toContain("sessions.empty");
  await clickRow("common:actions.retry");
  expect(fixture.listSessions.mock.calls).toEqual([["test"], ["test"]]);
  expect(document.body.textContent).toContain("sessions.empty");
  await chooseChat("sessions.new_chat");
  await act(async () => host.pickAgent({ id: "b" }));
  await press("message");
  await act(async () => host.typeText("Why?"));
  expect(fixture.createSession).not.toHaveBeenCalled();
  expect(fixture.calls).toHaveLength(0);
  await press("send");
  expect(fixture.createSession).toHaveBeenCalledExactlyOnceWith({ agent_id: "b", title: sideSession.title });
  expect(fixture.calls).toHaveLength(1);
  expect(fixture.calls[0].content).toBe(firstMessage.content);
});

it("retries a malformed list and lets the user remove the suggested issue after a failed send", async () => {
  created = true;
  fixture.listSessions.mockReturnValueOnce(Response.json({ invalid: true }));
  await openPicker();
  expect(document.body.textContent).toContain("sessions.load_error");
  await clickRow("common:actions.retry");
  await chooseChat(sideSession.title, "side");
  fixture.nextSend.mockRejectedValueOnce(Error("offline"));
  await act(async () => host.typeText("Question"));
  await press("send");
  expect(fixture.calls[0].content).toBe(`${issueLink} Question`);
  expect(drafts.getState().drafts.side).toBe("Question");
  expect(mentions.getState().scoped.side).toHaveLength(1);
  await act(async () => mentions.getState().remove("issue", host.issueId, "side"));
  await press("send");
  expect(fixture.calls[1].content).toBe("Question");
  expect(fixture.createSession).not.toHaveBeenCalled();
});

it("searches by agent and title, cancels, then resumes the exact chat with its promoted draft", async () => {
  created = true;
  answered = true;
  hasPinnedSession = true;
  const scope = "promoted";
  drafts.getState().openDirectDraft("side", scope);
  drafts.getState().setDraft(scope, "Existing draft");
  drafts.getState().setAttachments(scope, [{
    id: "file", localId: "file", filename: "spec.txt", mimeType: "text/plain", localUri: "file:///spec", status: "completed",
  }]);
  const previous = { type: "issue", id: "previous", name: "OPS-1" } as const;
  mentions.getState().toggle(previous, scope);
  await openPicker();
  expect(document.body.textContent).toContain("Planner");
  expect(document.body.textContent).toContain("Designer");
  expect(document.body.textContent).toContain("sessions.new_chat");
  await act(async () => host.typeText(" desiGner "));
  expect(document.body.textContent).not.toContain("Pinned");
  expect(document.body.textContent).toContain(sideSession.title);
  await act(async () => host.typeText("nothing"));
  expect(document.body.textContent).toContain("sessions.no_matches");
  await renderScreen("back");
  expect(host.replace).not.toHaveBeenCalled();
  expect(fixture.fetchMessages).not.toHaveBeenCalled();
  expect(mentions.getState().scoped[scope]).toEqual([previous]);

  await openPicker();
  await act(async () => host.typeText("0042"));
  expect(document.body.textContent).not.toContain("Planner");
  await chooseChat(sideSession.title, "side");
  expect(displayedChat().ids).toEqual(["reply"]);
  expect(document.querySelector("output")?.dataset.agent).toBe("b");
  expect(fixture.fetchMessages).toHaveBeenCalledExactlyOnceWith("test");
  expect(picker.getState().selectRequest).toBeNull();
  await renderScreen("back");
  await openPicker();
  await chooseChat("Pinned", "other");
  expect(document.querySelector("output")?.dataset.agent).toBe("a");
  expect(displayedChat().ids).toEqual([]);
  await act(async () => host.typeText("Other draft"));
  await renderScreen("back");
  await openPicker();
  await chooseChat(sideSession.title, "side");
  expect(fixture.calls).toHaveLength(0);
  expect(drafts.getState().drafts[scope]).toBe("Existing draft");
  expect(mentions.getState().scoped[scope]).toEqual([previous, { type: "issue", id: host.issueId, name: sideSession.title }]);
  await press("send");
  expect(fixture.createSession).not.toHaveBeenCalled();
  expect(fixture.calls).toHaveLength(1);
  expect(fixture.calls[0]).toMatchObject({
    workspace: "test", attachment_ids: ["file"],
    content: `[OPS-1](mention://issue/previous) ${issueLink} Existing draft\n\n!file[spec.txt](/api/attachments/file/download)`,
  });
  expect(drafts.getState().drafts).toEqual({ other: "Other draft" });
});

it("ignores foreign and project chats, and never substitutes a chat missing at open", async () => {
  fixture.listSessions.mockReturnValueOnce(Response.json([
    sideSession,
    { ...sideSession, id: "foreign", title: "Foreign", workspace_id: "another" },
    { ...sideSession, id: "private", title: "Private", creator_id: "another" },
    { ...sideSession, id: "lead", title: "Lead", is_project_main: true },
  ]));
  await openPicker();
  expect(document.body.textContent).not.toMatch(/Foreign|Private|Lead/);
  await clickRow(sideSession.title);
  host.params = host.replace.mock.lastCall![0].params;
  await act(async () => { client.setQueryData(chatKeys.sessions("test"), []); });
  await renderScreen("issue");
  expect(document.body.textContent).toContain("composer.unavailable");
  expect(fixture.fetchMessages).not.toHaveBeenCalled();
  expect(fixture.createSession).not.toHaveBeenCalled();
  expect(fixture.calls).toHaveLength(0);
});
