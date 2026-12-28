// @vitest-environment happy-dom
// React mounts the actual tab and both composers. Host controls and I/O are synthetic.
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import IssueChat from "@/app/(app)/[workspace]/issue/[id]/chat";
import ChatTab from "@/app/(app)/[workspace]/(tabs)/chat";
import { useChatDraftsStore, DRAFT_NEW_SESSION } from "@/data/stores/chat-drafts-store";
import { useChatSessionPickerStore } from "@/data/stores/chat-session-picker-store";
import { useMentionDraftStore } from "@/data/stores/mention-draft-store";
import { useWorkspaceStore } from "@/data/workspace-store";

const fixture = vi.hoisted(() => {
  process.env.EXPO_PUBLIC_API_URL = "https://api.example.test";
  return {
    existing: true,
    role: "member",
    issueId: "00000000-0000-4000-8000-000000000011",
    issueWorkspace: "test",
    requests: [] as { path: string; workspace: string | null }[],
    id: "00000000-0000-4000-8000-000000000719",
    calls: [] as { session: string; content: string; attachment_ids?: string[] }[],
    nextUpload: vi.fn(),
    nextSend: vi.fn(),
    createSession: vi.fn(),
    pickAgent: vi.fn<(agent: { id: string }) => void>(),
    typeText: vi.fn<(text: string) => void>(),
  };
});

type ButtonProps = { accessibilityLabel: string; onPress: () => void; disabled?: boolean };
function Button({ accessibilityLabel, onPress, disabled }: ButtonProps) {
  return createElement("button", { onClick: onPress, disabled, id: accessibilityLabel });
}
function Container({ children }: { children: ReactNode }) { return children; }
vi.mock("react-native", () => ({
  View: Container, ActivityIndicator: Container, Pressable: Button, Platform: { OS: "android" },
  TextInput: ({ onChangeText }: { onChangeText: (text: string) => void }) => {
    fixture.typeText.mockImplementation(onChangeText);
    return null;
  },
  Alert: { alert: vi.fn() }, Keyboard: { dismiss: vi.fn() },
  Networking: { clearCookies: (done: () => void) => done() },
}));
vi.mock("react-native-reanimated", () => ({}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("react-native-keyboard-controller", () => ({ KeyboardStickyView: Container }));
vi.mock("expo-router", () => ({
  router: {}, Stack: { Screen: () => null }, useFocusEffect: vi.fn(), useIsFocused: () => true,
  useLocalSearchParams: () => ({ workspace: "test", id: fixture.issueId }),
}));
vi.mock("@/components/ui/button", () => ({ Button }));
vi.mock("expo-haptics", () => ({ impactAsync: async () => {}, ImpactFeedbackStyle: {} }));
vi.mock("expo-image-picker", () => ({}));
vi.mock("expo-document-picker", () => ({
  getDocumentAsync: async () => ({ canceled: false, assets: [{ uri: "file:///a", name: "a.txt" }] }),
}));
vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "0.9.31" } } }));
vi.mock("expo-secure-store", () => ({ getItemAsync: async () => null, setItemAsync: vi.fn() }));
vi.mock("@expo/vector-icons", () => ({ Ionicons: () => null }));
vi.mock("@/components/ui/keyboard-avoiding-view", () => ({ KeyboardAvoidingView: Container }));
vi.mock("@/components/ui/icon-button", () => ({ IconButton: Button }));
vi.mock("@/components/ui/text", () => ({ Text: Container }));
vi.mock("@/components/ui/header", () => ({ Header: () => null }));
vi.mock("@/components/issue/composer-attachment-row", () => ({ ComposerAttachmentRow: () => null }));
vi.mock("@/components/chat/chat-title-button", () => ({ ChatTitleButton: () => null }));
vi.mock("@/components/chat/chat-session-actions", () => ({ ChatSessionActions: () => null }));
vi.mock("@/components/chat/chat-message-list", () => ({ ChatMessageList: () => null }));
vi.mock("@/components/chat/agent-picker-sheet", () => ({
  AgentPickerSheet: ({ onPick }: { onPick: (agent: { id: string }) => void }) => {
    fixture.pickAgent.mockImplementation(onPick);
    return null;
  },
}));
vi.mock("@/components/chat/no-agent-banner", () => ({ NoAgentBanner: () => null }));
vi.mock("@/components/chat/offline-banner", () => ({ OfflineBanner: () => null }));
vi.mock("@/components/chat/runtime-required-banner", () => ({ RuntimeRequiredBanner: () => null }));
vi.mock("@/lib/theme", () => ({ THEME: { light: {} } }));
vi.mock("@/lib/use-color-scheme", () => ({ useColorScheme: () => ({ colorScheme: "light" }) }));
vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (key: string) => key }) }));
vi.mock("@/lib/workspace-agent-availability", () => ({ useWorkspaceAgentAvailability: () => "online" }));
vi.mock("@/lib/use-agent-presence", () => ({ useAgentPresence: () => "loading" }));
vi.mock("@/data/auth-store", () => ({ useAuthStore: () => "owner" }));
vi.mock("@/data/realtime/use-chat-session-realtime", () => ({ useChatSessionRealtime: vi.fn() }));
vi.mock("@tanstack/react-query", async (original) => ({
  ...await original<typeof import("@tanstack/react-query")>(),
  useQuery: ({ queryKey }: { queryKey: string[] }) => {
    const agents = ["a", "b"].map(id => ({ id, runtime_id: "runtime", owner_id: "owner" }));
    if (queryKey[0] === "issues" && queryKey[2] === "detail") {
      return { data: { id: queryKey[3], workspace_id: fixture.issueWorkspace, identifier: "OPS7-0042" } };
    }
    if (queryKey[0] === "agents") return { data: agents };
    if (queryKey[0] === "members") return { data: [{ user_id: "owner", role: fixture.role }] };
    if (queryKey[1] === "test" && queryKey[2] === "sessions" && fixture.existing) {
      return { data: agents.map(agent => ({ id: agent.id, agent_id: agent.id, status: "active" })) };
    }
    return {};
  },
}));

let root: Root;
let client: QueryClient;
const picker = useChatSessionPickerStore;
const drafts = useChatDraftsStore;
const mentions = useMentionDraftStore;
const issue = { type: "issue" as const, id: "issue", name: "TEST-1" };
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("FormData", class { append() {} });
  fixture.calls = [];
  fixture.role = "member";
  fixture.issueWorkspace = "test";
  fixture.requests = [];
  fixture.nextUpload.mockReset();
  fixture.nextSend.mockReset();
  fixture.createSession.mockReset().mockResolvedValue({ id: "created" });
  fixture.typeText.mockReset();
  fixture.pickAgent.mockReset();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    fixture.requests.push({ path: new URL(url).pathname, workspace: new Headers(init.headers).get("X-Workspace-ID") });
    if (url.endsWith("/api/chat/sessions")) {
      return Response.json(await fixture.createSession(JSON.parse(String(init.body))));
    }
    if (url.endsWith("/upload-file")) {
      const id = await fixture.nextUpload() ?? fixture.id;
      return Response.json({ id, filename: "a.txt", url: "storage" });
    }
    const session = url.match(/\/sessions\/([^/]+)\/messages$/)?.[1];
    if (!session) throw Error("Unexpected request");
    const body = JSON.parse(String(init.body));
    fixture.calls.push({ session, ...body });
    await fixture.nextSend();
    return Response.json({ message_id: "msg", task_id: "task", attachment_ids: body.attachment_ids });
  });
  picker.getState().reset();
  drafts.setState(drafts.getInitialState());
  mentions.setState(mentions.getInitialState());
  useWorkspaceStore.setState({ currentWorkspaceId: "test", currentWorkspaceSlug: "test" });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  client = new QueryClient();
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function press(label: string) {
  const button = document.getElementById(`composer.${label}`) as HTMLButtonElement;
  expect(button?.disabled).toBe(false);
  await act(async () => button.click());
}

async function prepare(existing: boolean, text: string) {
  fixture.existing = existing;
  drafts.getState().setDraft(existing ? "a" : DRAFT_NEW_SESSION, text);
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(ChatTab))));
  expect(picker.getState().activeSessionId).toBe(existing ? "a" : null);
  await press("message");
  await press("upload_file");
  expect(fixture.nextUpload).toHaveBeenCalledTimes(1);
}

async function selectB() {
  await act(async () => picker.getState().requestSelect("b"));
  expect(picker.getState().activeSessionId).toBe("b");
}

it("sends a file-only message to the originating conversation", async () => {
  await prepare(true, "");
  await press("send");
  expect(fixture.calls).toMatchObject([{ session: "a", attachment_ids: [fixture.id] }]);
});

async function expectEmptyDraft() {
  if (document.getElementById("composer.message")) await press("message");
  const send = document.getElementById("composer.send") as HTMLButtonElement | null;
  expect(send?.disabled).toBe(true);
}

it("keeps an empty B unsendable after picking a file in A", async () => {
  await prepare(true, "");
  await selectB();
  await expectEmptyDraft();
  expect(fixture.calls).toEqual([]);
});

it("keeps an upload that finishes after the switch in its original conversation", async () => {
  let complete!: () => void;
  fixture.nextUpload.mockImplementationOnce(() => new Promise<void>(resolve => { complete = resolve; }));
  await prepare(true, "");
  await selectB();
  await act(async () => complete());
  await expectEmptyDraft();
  expect(fixture.calls).toEqual([]);
  await act(async () => picker.getState().requestSelect("a"));
  if (!document.getElementById("composer.send")) await press("message");
  await press("send");
  expect(fixture.calls).toMatchObject([{ session: "a", attachment_ids: [fixture.id] }]);
});

it("sends B's existing text without A's file after switching", async () => {
  drafts.getState().setDraft("b", "for B");
  await prepare(true, "for A");
  await selectB();
  if (!document.getElementById("composer.send")) await press("message");
  await press("send");
  expect(fixture.calls[0]).toMatchObject({ session: "b", content: "for B" });
  expect(fixture.calls[0].attachment_ids).toBeUndefined();
});

it.each([true, false])("retries the full message after a failed POST (existing=%s)", async (existing) => {
  fixture.nextSend.mockRejectedValueOnce(new Error("synthetic send failure"));
  await prepare(existing, "read the report");
  await act(async () => mentions.getState().toggle(issue, existing ? "a" : DRAFT_NEW_SESSION));
  await press("send");
  const session = existing ? "a" : "created";
  expect(picker.getState().activeSessionId).toBe(session);
  expect(fixture.calls[0]).toMatchObject({ session, attachment_ids: [fixture.id] });
  expect(fixture.calls[0].content).toBe(
    `[TEST-1](mention://issue/issue) read the report\n\n!file[a.txt](/api/attachments/${fixture.id}/download)`,
  );
  if (!document.getElementById("composer.send")) await press("message");
  await press("send");
  expect(fixture.calls[1]).toEqual(fixture.calls[0]);
  expect(fixture.createSession).toHaveBeenCalledTimes(existing ? 0 : 1);
});

it("keeps A's file out of B when A's POST fails after switching", async () => {
  let reject!: (reason: Error) => void;
  fixture.nextSend.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  await prepare(true, "for A");
  await press("send");
  await selectB();
  await act(async () => reject(Error("synthetic send failure")));
  await expectEmptyDraft();
  expect(fixture.calls.map(call => call.session)).toEqual(["a"]);
  await act(async () => picker.getState().requestSelect("a"));
  await press("send");
  expect(fixture.calls[1]).toEqual(fixture.calls[0]);
});

it("keeps unsaved drafts separate when creating chats with two agents concurrently", async () => {
  let finishA!: (session: { id: string }) => void;
  fixture.createSession.mockReturnValueOnce(new Promise(resolve => { finishA = resolve; }))
    .mockResolvedValueOnce({ id: "created-b" });
  await prepare(false, "for A");
  await act(async () => fixture.pickAgent({ id: "b" }));
  await expectEmptyDraft();
  await act(async () => fixture.typeText("for B"));
  await act(async () => fixture.pickAgent({ id: "a" }));
  await press("send");
  await act(async () => fixture.pickAgent({ id: "b" }));
  await press("message");
  await press("send");
  await act(async () => finishA({ id: "created-a" }));
  expect(picker.getState().activeSessionId).toBe("created-b");
  expect(fixture.createSession.mock.calls).toEqual([[{ agent_id: "a" }], [{ agent_id: "b" }]]);
  expect(fixture.calls).toMatchObject([
    { session: "created-b", content: "for B" },
    { session: "created-a", attachment_ids: [fixture.id] },
  ]);
  expect(fixture.calls[0].attachment_ids).toBeUndefined();
  expect(fixture.calls[1].content).toContain("for A");
});

it.each(["success", "failure", "clear"])("preserves edits across the first send (%s)", async outcome => {
  let settle!: () => void;
  fixture.nextSend.mockReturnValueOnce(new Promise<void>((resolve, reject) => {
    settle = outcome === "success" ? resolve : () => reject(Error("send failed"));
  }));
  await prepare(false, "previous");
  await press("send");
  await act(async () => fixture.typeText("new text"));
  if (outcome === "clear") await act(async () => fixture.typeText(""));
  await act(async () => settle());
  if (outcome === "clear") {
    await expectEmptyDraft();
    return;
  }
  await press("send");
  expect(fixture.calls[1]).toMatchObject({ session: "created", content: "new text" });
  expect(fixture.calls[1].attachment_ids).toBeUndefined();
});

it("keeps edits and an in-flight upload through session creation", async () => {
  const followUpId = "00000000-0000-4000-8000-000000000720";
  let create!: (session: { id: string }) => void;
  let complete!: (id: string) => void;
  fixture.createSession.mockReturnValueOnce(new Promise(resolve => { create = resolve; }));
  fixture.nextSend.mockRejectedValueOnce(Error("send failed"));
  await prepare(false, "previous");
  await press("send");
  await act(async () => fixture.typeText("follow up"));
  await act(async () => mentions.getState().toggle(issue, DRAFT_NEW_SESSION));
  fixture.nextUpload.mockReturnValueOnce(new Promise<string>(resolve => { complete = resolve; }));
  await press("upload_file");
  await act(async () => create({ id: "created" }));
  await act(async () => complete(followUpId));
  await press("send");
  expect(fixture.calls[1]).toMatchObject({
    session: "created",
    content: `[TEST-1](mention://issue/issue) follow up\n\n!file[a.txt](/api/attachments/${followUpId}/download)`,
    attachment_ids: [followUpId],
  });
  await act(async () => fixture.pickAgent({ id: "a" }));
  await expectEmptyDraft();
});

it.each(["delete", "workspace", "reopen"])("discards inactive drafts and ignores a late rollback on %s", async action => {
  let reject!: (reason: Error) => void;
  fixture.nextSend.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
  await prepare(true, "for A");
  await act(async () => mentions.getState().toggle(issue, "a"));
  await press("send");
  await selectB();
  await act(async () => {
    if (action === "delete") drafts.getState().discardDirectDrafts("a");
    else await useWorkspaceStore.getState().setCurrentWorkspace("other", "other");
  });
  expect(drafts.getState().directScopes.a).toBeUndefined();
  if (action === "reopen") {
    await act(async () => useWorkspaceStore.getState().setCurrentWorkspace("test", "test"));
    expect(picker.getState().activeSessionId).toBe("a");
  }
  await act(async () => reject(Error("send failed")));
  expect(drafts.getState().drafts).toEqual({});
  expect(drafts.getState().attachments).toEqual({});
  expect(mentions.getState().scoped).toEqual({});
});

const sideSession = { id: "side", workspace_id: "test", creator_id: "owner", agent_id: "b" };

async function openIssueChat() {
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(IssueChat))));
}

async function composeIssueMessage() {
  await openIssueChat();
  await act(async () => fixture.pickAgent({ id: "b" }));
  await press("message");
  await act(async () => fixture.typeText("Why did this happen?"));
}

it("posts the real issue link once, then continues in the new chat without issue writes", async () => {
  fixture.createSession.mockResolvedValue(sideSession);
  picker.getState().setActiveSessionId("a");
  drafts.getState().setDraft("a", "unrelated chat");
  mentions.getState().toggle(issue);
  await composeIssueMessage();
  expect(fixture.requests).toEqual([]);
  await press("send");
  expect(fixture.createSession.mock.calls).toEqual([[{ agent_id: "b", title: "OPS7-0042" }]]);
  await press("message");
  await act(async () => fixture.typeText("Please elaborate"));
  await press("send");
  expect(fixture.calls).toMatchObject([
    { session: "side", content: `[OPS7-0042](mention://issue/${fixture.issueId})\n\nWhy did this happen?` },
    { session: "side", content: "Please elaborate" },
  ]);
  expect(fixture.requests).toEqual([
    { path: "/api/chat/sessions", workspace: "test" },
    { path: "/api/chat/sessions/side/messages", workspace: "test" },
    { path: "/api/chat/sessions/side/messages", workspace: "test" },
  ]);
  expect(picker.getState().activeSessionId).toBe("a");
  expect(drafts.getState().drafts.a).toBe("unrelated chat");
  expect(mentions.getState().mentions).toEqual([issue]);
});

it("recovers from a create failure and retries a failed first message in the same linked chat", async () => {
  fixture.createSession.mockRejectedValueOnce(Error("offline")).mockResolvedValue(sideSession);
  fixture.nextSend.mockRejectedValueOnce(Error("failed POST"));
  await composeIssueMessage();
  await press("send");
  expect(fixture.calls).toEqual([]);
  await press("send");
  await press("send");
  expect(fixture.createSession).toHaveBeenCalledTimes(2);
  expect(fixture.calls).toHaveLength(2);
  expect(fixture.calls[0].content).toContain(`(mention://issue/${fixture.issueId})`);
  expect(fixture.calls[1]).toEqual(fixture.calls[0]);
});

it("ignores rapid resubmission and a late create after switching issues", async () => {
  let finish!: (session: typeof sideSession) => void;
  fixture.createSession.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await composeIssueMessage();
  const send = document.getElementById("composer.send")!;
  await act(async () => { send.click(); send.click(); });
  const original = fixture.issueId;
  fixture.issueId = "00000000-0000-4000-8000-000000000012";
  await openIssueChat();
  await act(async () => finish(sideSession));
  expect(fixture.createSession).toHaveBeenCalledTimes(1);
  expect(fixture.calls).toEqual([]);
  await expectEmptyDraft();
  fixture.issueId = original;
});

it.each(["guest", "other workspace"])("blocks an unavailable issue chat for %s", async reason => {
  if (reason === "guest") fixture.role = "guest";
  else fixture.issueWorkspace = "other";
  await openIssueChat();
  expect(document.getElementById("composer.message")).toBeNull();
  expect(fixture.requests).toEqual([]);
});

it("drops only the unsent issue draft on Back", async () => {
  drafts.getState().setDraft(DRAFT_NEW_SESSION, "ordinary draft");
  await composeIssueMessage();
  await act(async () => root.render(null));
  expect(drafts.getState().drafts).toEqual({ [DRAFT_NEW_SESSION]: "ordinary draft" });
  expect(fixture.requests).toEqual([]);
});

it.each(["workspace_id", "agent_id", "creator_id"])("rejects a mismatched %s on the new session", async field => {
  fixture.createSession.mockResolvedValue({ ...sideSession, [field]: "other" });
  await composeIssueMessage();
  await press("send");
  expect(fixture.calls).toEqual([]);
  expect(Object.values(drafts.getState().drafts)).toContain("Why did this happen?");
});
