// @vitest-environment happy-dom
// Mount the routes, picker, composer and pinned keyboard controller. The native
// window, worklet scheduler and Yoga measurements are simulated in this suite.
import { act, createContext, createElement, useEffect, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { host, SessionList } from "./direct-chat-test-host";
import { AgentSchema, EMPTY_ISSUE_FALLBACK } from "./schemas";
import { useWorkspaceStore } from "./workspace-store";
import { useReplyTargetStore } from "./stores/reply-target-store";
import { useChatDraftsStore } from "./stores/chat-drafts-store";
import { useMentionDraftStore } from "./stores/mention-draft-store";

const issue = { ...EMPTY_ISSUE_FALLBACK, workspace_id: "test", id: host.issueId, identifier: "EX-1",
  description: "Long description paragraph.\n\n".repeat(40) + "Description end",
};
const comments = Array.from({ length: 5 }, (_, index) => ({
  id: `c${index}`, type: "comment", content: `Comment ${index}`, created_at: `2026-01-0${index + 1}`,
}));
let messageCount = 12;
let timedReply = false;
function history(session: string) {
  return Array.from({ length: messageCount }, (_, index) => ({
    id: `m${index}`, chat_session_id: session, role: "user", content: `hello ${index}`,
    ...(timedReply && index === messageCount - 1 && {
      role: "assistant", elapsed_ms: 3000, created_at: "2026-01-01T09:00:00Z",
    }),
  }));
}
const directSession = { id: "direct", title: "Planning", agent_id: "one", workspace_id: "test", creator_id: "owner" };
const createComment = vi.fn();
const scrollToEnd = vi.fn();
const getLayout = vi.fn<() => { y: number; height: number } | undefined>();
const measureInner = vi.fn<(receive: (x: number, y: number, width: number, height: number) => void) => void>();
const dismissKeyboard = vi.fn();
const agents = ["one", "two"].map(id => AgentSchema.parse({ id, name: id, runtime_id: "r", owner_id: "owner" }));
const frame = { height: 568, top: 88, safe: 24, origin: 0 };
let availability = "online";
let stackHidden = false;
type Layout = (event: { nativeEvent: { layout: { y: number; height: number; width?: number } } }) => void;
type Event = { height: number; progress: number };
type Handler = { onStart(event: Event): void; onMove(event: Event): void; onEnd(event: Event): void };
const handlers = new Set<Handler>();
const keyboardEvents = new Map<string, (event: Event) => void>();
let measureKeyboardView: Layout;
let measureContent: Layout | undefined;
let measureTabs: Layout;
type ListProps = {
  ref: Ref<unknown>;
  ListHeaderComponent?: ReactNode;
  ListFooterComponent?: ReactNode;
  data: unknown[];
  keyExtractor(item: unknown): string;
  renderItem(args: { item: unknown }): ReactNode;
  contentContainerStyle: { paddingBottom: number };
  maintainVisibleContentPosition: { autoscrollToBottomThreshold?: number };
  onLayout: Layout;
  onContentSizeChange(width: number, height: number): void;
  onScroll(event: { nativeEvent: {
    contentOffset: { y: number }; contentSize: { height: number }; layoutMeasurement: { height: number };
  } }): void;
};
let list: ListProps;
let animatedPadding: () => { paddingBottom: number };
// The Android controller uses getLocationOnScreen, including the split's origin.
const position = vi.fn(async () => ({ x: 0, y: frame.origin + frame.top }));
const navigation = { isFocused: () => true, setOptions: vi.fn() };
const navigate = vi.fn();
const menu = vi.fn();

vi.doMock("@/components/ui/header", () => ({ Header: () => createElement("header") }));
vi.doMock("@/lib/i18n", () => ({ useLocale: () => "en", useT: () => ({ t: (key: string) => key }) }));
vi.doMock("@/components/ui/text", () => ({
  TextClassContext: createContext(""),
  Text: ({ children, className }: Box) => createElement("span", { className }, children),
}));
vi.doUnmock("@/components/ui/keyboard-avoiding-view");
vi.doUnmock("@/components/chat/agent-picker-sheet");
vi.doUnmock("@/components/chat/offline-banner");
vi.doMock("@/lib/use-agent-presence", () => ({ useAgentPresence: () => ({ availability }) }));
vi.doMock("expo-router/react-navigation", () => ({ useHeaderHeight: () => stackHidden ? 0 : frame.top }));
vi.doUnmock("@/components/issue/composer-attachment-row");
vi.doMock("nativewind", () => ({ cssInterop: vi.fn() }));
vi.doMock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: frame.safe, top: 24 }),
  SafeAreaView: ({ children, edges }: Box & { edges: string[] }) => createElement("div", {
    style: { paddingBottom: edges.includes("bottom") ? frame.safe : 0 },
  }, children),
}));
vi.doMock("react-native-keyboard-controller/src/bindings", () => ({
  KeyboardControllerNative: { viewPositionInWindow: position },
  KeyboardEvents: { addListener: (name: string, listener: (event: Event) => void) => keyboardEvents.set(name, listener) },
}));
vi.doMock("react-native-keyboard-controller/src/context", () => ({
  useKeyboardContext: () => ({ reanimated: { height: { value: 0 }, progress: { value: 0 } } }),
}));
vi.doMock("react-native-keyboard-controller/src/hooks", () => ({
  useWindowDimensions: () => frame,
  useKeyboardHandler: (handler: Handler) => useEffect(() => {
    const events = {
      ...handler,
      onStart(event: Event) {
        if (event.height) keyboardEvents.get("keyboardWillShow")?.(event);
        handler.onStart(event);
      },
      onEnd(event: Event) {
        handler.onEnd(event);
        if (!event.height) keyboardEvents.get("keyboardDidHide")?.(event);
      },
    };
    handlers.add(events);
    return () => { handlers.delete(events); };
  }, [handler]),
}));
type Box = { children?: ReactNode; style?: object; className?: string; onLayout?: Layout };
vi.doMock("react-native-reanimated", () => ({
  useSharedValue: (value: unknown) => useRef({ value }).current,
  useDerivedValue: (read: () => unknown) => ({ get value() { return read(); } }),
  useAnimatedStyle: (read: typeof animatedPadding) => read,
  interpolate: (progress: number, _: number[], [, end]: number[]) => progress * end,
  runOnUI: (worklet: unknown) => worklet,
  default: {
    View: ({ ref, children, onLayout, style }: Box & { ref: Ref<HTMLDivElement>; onLayout: Layout; style: [object, typeof animatedPadding] }) => {
      measureKeyboardView = onLayout;
      animatedPadding = style[1];
      return createElement("div", { ref, id: "keyboard", style: style[0] }, children);
    },
  },
}));
vi.doMock("react-native-keyboard-controller", async () => {
  const controller = await vi.importActual<{ default: unknown }>("react-native-keyboard-controller/src/components/KeyboardAvoidingView/index.tsx");
  const { KeyboardController } = await vi.importActual("react-native-keyboard-controller/src/module");
  return {
    KeyboardController,
    useWindowDimensions: () => frame,
    KeyboardAvoidingView: controller.default,
    KeyboardStickyView: () => { throw Error("Duplicate keyboard handler"); },
  };
});
vi.doMock("react-native", () => ({
  FlatList: SessionList,
  Platform: { OS: "android" },
  View: function TestView({ ref, children, style, className, onLayout }: Box & { ref?: Ref<unknown> }) {
    useImperativeHandle(ref, () => ({ measure: measureInner }));
    if (onLayout && className === "flex-1") measureContent = onLayout;
    else if (onLayout) measureTabs = onLayout;
    const flatStyle = Array.isArray(style) ? Object.assign({}, ...style) : style;
    return createElement("div", { className, style: flatStyle }, children);
  },
  Modal: ({ visible, children }: Box & { visible: boolean }) => visible ? createElement("section", null, children) : null,
  ScrollView: ({ children, horizontal, style }: Box & { horizontal: boolean }) =>
    createElement("div", { id: horizontal ? "chips" : "scroll", style }, children),
  Pressable: ({ children, onPress, accessibilityLabel, accessibilityRole, style }: Box & {
    onPress: () => void; accessibilityLabel?: string; accessibilityRole?: string;
  }) => createElement("div", { onClick: onPress, id: accessibilityLabel, role: accessibilityRole, style }, children),
  TextInput: ({ ref, style, value, multiline, onChangeText }: {
    ref: Ref<HTMLTextAreaElement>;
    style: { flexShrink: number; minHeight: number; maxHeight: number };
    value: string;
    multiline: boolean;
    onChangeText(text: string): void;
  }) => {
    host.typeText.mockImplementation(onChangeText);
    return createElement(multiline ? "textarea" : "input", {
      ref, style: { minHeight: style.minHeight, maxHeight: style.maxHeight },
      value, readOnly: true, "data-shrink": style.flexShrink,
    });
  },
  RefreshControl: () => null,
  Keyboard: { dismiss: dismissKeyboard }, Alert: { alert: vi.fn() }, ActivityIndicator: () => null,
}));
vi.doMock("expo-router", () => ({
  router: { navigate, replace: navigate }, useNavigation: () => navigation,
  Stack: { Screen: ({ options }: { options: { headerRight?: () => ReactNode } }) => options.headerRight?.() },
  useFocusEffect: vi.fn(), useIsFocused: () => true,
  useLocalSearchParams: () => navigate.mock.lastCall?.[0].params ?? { workspace: "test", id: issue.id, tab: "chat" },
}));
vi.doMock("@tanstack/react-query", async () => ({
  ...await vi.importActual<typeof import("@tanstack/react-query")>("@tanstack/react-query"),
  useInfiniteQuery: () => ({ data: { pages: [{ messages: history("s") }] } }),
  useQuery: ({ queryKey }: { queryKey: string[] }) => {
    if (queryKey[0] === "workspaces") return { isFetchedAfterMount: true, data: [{ id: "test", feature_flags: { multica_v1: true } }] };
    if (queryKey[0] === "projects") return { isFetchedAfterMount: true, data: {
      id: issue.id, workspace_id: "test", lead_agent_id: "one", chat_session_id: "s",
    } };
    if (queryKey[1] === "project-session") return { isFetchedAfterMount: true, isSuccess: true, data: {
      ...directSession, id: "s", is_project_main: true, project_id: issue.id,
    } };
    if (queryKey[0] === "agents") return { isFetchedAfterMount: true, data: agents };
    if (queryKey[0] === "members") return { isFetchedAfterMount: true, data: [{ user_id: "owner", role: "member" }] };
    if (queryKey[2] === "detail") return { data: issue };
    if (queryKey[2] === "timeline") return { data: comments };
    if (queryKey[2] === "sessions") return { data: [directSession, { ...directSession, id: "second", title: "Other" }] };
    if (queryKey[1] === "messages" && queryKey[2]) {
      return { data: history(queryKey[2]) };
    }
    if (queryKey[1] === "pending-task") return { data: {} };
    return {};
  },
}));
vi.mock("@/data/api", () => ({
  ApiError: class extends Error {},
  api: {
    uploadFile: async () => ({ id: "file" }),
    markChatSessionRead: async () => {},
    createChatSession: async () => ({ id: "side", workspace_id: "test", agent_id: "two", creator_id: "owner" }),
    sendChatMessage: async () => ({ message_id: "msg", task_id: "task", attachment_ids: ["file"] }),
  },
}));
vi.mock("@/data/realtime/use-chat-session-realtime", () => ({ useChatSessionRealtime: vi.fn() }));
vi.mock("@/components/ui/actor-avatar", () => ({ ActorAvatar: () => null, useSharedActors: () => ({ getName: () => "Author" }), ActorAvatarProvider: ({ children }: Box) => children }));
vi.mock("expo-clipboard", () => ({}));
vi.mock("@/lib/use-action-sheet", () => ({ useActionSheet: () => ({ showActionSheetWithOptions: menu }) }));
vi.mock("@/lib/use-ws-subscriptions", () => ({ useWSSubscriptions: vi.fn() }));
vi.mock("@/data/mutations/projects", () => ({ useDeleteProject: vi.fn() }));
vi.mock("@/data/realtime/use-project-realtime", () => ({ useProjectRealtime: vi.fn() }));
vi.mock("@/data/realtime/use-project-lead-realtime", () => ({ useProjectLeadRealtime: vi.fn() }));
vi.mock("@/components/project/project-header-card", () => ({}));
vi.mock("@/components/project/project-info", () => ({}));
vi.mock("@/components/project/project-properties-section", () => ({}));
vi.mock("@/components/project/project-related-issues", () => ({}));
vi.mock("@/components/project/project-resources-section", () => ({}));
vi.mock("@/components/ui/tabs", () => ({
  Tabs: ({ children }: Box) => createElement("div", { id: "tabs" }, children),
  TabsList: ({ children }: Box) => children,
  TabsTrigger: ({ children }: Box) => children,
}));
vi.mock("@/data/realtime/use-issue-realtime", () => ({ useIssueRealtime: vi.fn() }));
vi.mock("@/data/mutations/issues", async (original) => ({
  ...await original<typeof import("@/data/mutations/issues")>(),
  useDeleteIssue: vi.fn(),
  useToggleCommentReaction: () => ({}),
  useCreateComment: () => ({ mutateAsync: createComment }),
}));
vi.mock("@/data/mutations/pins", () => ({ useCreatePin: vi.fn(), useDeletePin: vi.fn() }));
vi.mock("@/components/issue/agent-header-badge", () => ({ AgentHeaderBadge: () => null }));
vi.mock("@/components/issue/issue-header-card", () => ({ IssueHeaderCard: () => null }));
vi.mock("@/components/issue/issue-children", () => ({ IssueChildren: () => null }));
vi.mock("@/components/issue/issue-reaction-row", () => ({ IssueReactionRow: () => null }));
vi.mock("@/components/issue/activity-row", () => ({ ActivityRow: () => null }));
vi.mock("@/components/issue/comment-context-menu", () => ({ useCommentLongPress: () => ({ isPressed: false }) }));
vi.mock("@/lib/time-ago", () => ({ timeAgo: () => "now" }));
vi.mock("@/data/attachment-media", () => ({}));
vi.mock("@/lib/markdown/lightbox-provider", () => ({ useLightbox: () => ({}) }));
vi.mock("@/lib/markdown", () => ({
  Markdown: ({ content, compact }: { content: string; compact?: boolean }) =>
    createElement("span", { "data-compact": !!compact }, content),
}));
vi.mock("@/lib/markdown/image-sequence", () => ({ ImageSequenceProvider: ({ children }: Box) => children }));
vi.mock("@/components/ui/collapsible", () => ({}));
vi.mock("@/components/issue/comment-attachment-list", () => ({ CommentAttachmentList: () => null }));
vi.mock("@/components/chat/message-long-press", () => ({ useChatMessageLongPress: () => ({}) }));
vi.mock("@/components/chat/chat-timeline", () => ({}));
vi.mock("@/components/chat/status-pill", () => ({}));
vi.mock("@/components/chat/chat-text-selection", () => ({}));
vi.mock("@shopify/flash-list", () => ({
  useRecyclingState: useState,
  FlashList: function TestList(props: ListProps) {
    list = props;
    useImperativeHandle(props.ref, () => ({ scrollToEnd, getLayout, getNativeScrollRef: () => ({ scrollToEnd }) }));
    return createElement("div", { id: "history" }, props.ListHeaderComponent,
      props.data.map(item => createElement("article", { key: props.keyExtractor(item) }, props.renderItem({ item }))),
      props.ListFooterComponent);
  },
}));

const { default: IssueChat } = await import("@/app/(app)/[workspace]/issue/[id]/chat");
const { default: ChatSessions } = await import("@/app/(app)/[workspace]/chat-sessions");
const { default: ChatTab } = await import("@/app/(app)/[workspace]/(tabs)/chat");
const { default: ProjectDetail } = await import("@/app/(app)/[workspace]/project/[id]");
const { default: IssueDetail } = await import("@/app/(app)/[workspace]/issue/[id]");
let root: Root;
let client: QueryClient;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  keyboardEvents.get("keyboardDidHide")?.({ height: 0, progress: 0 });
  navigate.mockReset();
  position.mockReset();
  getLayout.mockReset();
  measureInner.mockReset();
  Object.assign(frame, { height: 568, top: 88, safe: 24, origin: 0 });
  availability = "online";
  stackHidden = false;
  messageCount = 12;
  timedReply = false;
  useWorkspaceStore.setState({ currentWorkspaceId: "test", currentWorkspaceSlug: "test" });
  useChatDraftsStore.setState(useChatDraftsStore.getInitialState());
  useMentionDraftStore.setState(useMentionDraftStore.getInitialState());
  root = createRoot(document.body.appendChild(document.createElement("div")));
  client = new QueryClient();
});
afterEach(async () => {
  await act(async () => root.unmount());
  expect(handlers.size).toBe(0);
  client.clear();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
async function render(screen: ReactNode) {
  measureContent = undefined;
  await act(async () => root.render(createElement(QueryClientProvider, { client }, screen)));
}
async function openIssuePicker() {
  await render(createElement(IssueDetail));
  await act(async () => document.getElementById("menu.issue_actions")!.click());
  const [{ options }, select] = menu.mock.lastCall!;
  await act(async () => select(options.indexOf("menu.chat")));
  expect(navigate).toHaveBeenCalledWith({ pathname: "/[workspace]/chat-sessions", params: { workspace: "test", issueId: issue.id } });
  await render(createElement(ChatSessions));
}
async function openIssue() {
  await openIssuePicker();
  const newChat = [...document.querySelectorAll("button")].find(button => button.textContent === "sessions.new_chat");
  await act(async () => newChat!.click());
  expect(navigate).toHaveBeenCalledWith({ pathname: "/[workspace]/issue/[id]/chat", params: { workspace: "test", id: issue.id } });
  await render(createElement(IssueChat));
  const second = [...document.querySelectorAll<HTMLElement>("section #scroll > div")].find(row => row.textContent?.includes("two"))!;
  await act(async () => second.click());
  expect(document.querySelector("section")).toBeNull();
  expect(document.getElementById("scroll")).toBeTruthy();
}
async function measure(bottomInset: number, localY = 0) {
  const height = frame.height - frame.top - bottomInset;
  await act(async () => measureKeyboardView({ nativeEvent: { layout: { y: localY, height } } }));
  return height;
}
function keyboardEventsOnly(height: number) {
  const event = { height, progress: height ? 1 : 0 };
  for (const handler of handlers) {
    handler.onStart(event);
    handler.onMove(event);
    handler.onEnd(event);
  }
}
async function keyboard(height: number, container: number) {
  keyboardEventsOnly(height);
  const available = container - animatedPadding().paddingBottom;
  await act(async () => measureContent?.({ nativeEvent: { layout: { y: 0, height: available } } }));
  return available;
}

async function composeWithChips(pill = "composer.message") {
  await act(async () => document.getElementById(pill)!.click());
  const text = "a line\n".repeat(12);
  await act(async () => host.typeText(text));
  const store = useChatDraftsStore.getState();
  const [scope] = Object.keys(store.drafts);
  await act(async () => {
    store.setAttachments(scope, [{ id: "file", localId: "f", localUri: "file:///a", filename: "a.txt", mimeType: "text/plain", status: "completed" }]);
    useMentionDraftStore.getState().toggle({ type: "issue", name: "EX-2", id: "other" }, scope);
  });
  return text;
}

it("accounts for the sheet header during search and keeps the resumed draft above the keyboard", async () => {
  useChatDraftsStore.getState().setDraft("direct", "Keep this draft");
  await openIssuePicker();
  await act(async () => host.typeText("Planning"));
  const container = await measure(frame.safe);
  expect(await keyboard(320, container)).toBe(160);
  const chat = document.querySelector<HTMLElement>('[role="button"]')!;
  expect(chat.textContent).toContain("Planning");
  await act(async () => chat.click());
  expect(navigate).toHaveBeenLastCalledWith({
    pathname: "/[workspace]/issue/[id]/chat",
    params: { workspace: "test", id: issue.id, sessionId: "direct" },
  });
  await render(createElement(IssueChat));
  expect(document.querySelector("section")).toBeNull();
  const height = await measure(frame.safe);
  for (const ime of [0, 320, 0]) {
    expect(await keyboard(ime, height)).toBe(frame.height - frame.top - Math.max(ime, frame.safe));
    expect(document.querySelector("textarea")?.value).toBe("Keep this draft");
    expect(document.getElementById("chips")?.textContent).toContain(issue.identifier);
    expect(document.getElementById("history")?.textContent).toContain("hello 11");
  }
});

it.each([[568, 88, 24], [640, 103, 0], [780, 80, 48]])("fits the issue composer in a %i dp window", async (height, top, safe) => {
  Object.assign(frame, { height, top, safe });
  await openIssue();
  const outer = document.getElementById("keyboard")!.parentElement!;
  const container = await measure(parseFloat(outer.style.paddingBottom) || 0);
  expect(position).not.toHaveBeenCalled();
  expect(measureContent).toBeDefined();
  const text = await composeWithChips();
  const editor = document.querySelector("textarea")!;
  const boundaries = [320, 319, 184, 183, 152, 151, 144, 143, 100, 99, 76, 75, 64, 44];
  const keyboards = boundaries.map(remaining => height - top - remaining);
  for (const ime of [0, 320, 354, 410, 320, 0, ...keyboards, 0]) {
    const available = await keyboard(ime, container);
    expect(top + available).toBe(height - Math.max(ime, safe));
    expect(document.querySelector("textarea")).toBe(editor);
    expect(editor.value).toBe(text);
    expect(editor.dataset.shrink).toBe("1");
    const send = document.getElementById("composer.send") as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    const toolbar = send.parentElement!;
    const card = editor.parentElement!;
    expect(card.classList.contains("shrink")).toBe(true);
    const composer = card.parentElement!;
    expect(composer.style.flexShrink).toBe("1");
    const history = composer.previousElementSibling as HTMLElement;
    expect(history.contains(document.getElementById("scroll"))).toBe(true);
    expect(history.style.overflow).toBe("hidden");
    const chips = document.getElementById("chips")!;
    expect(chips.textContent).toContain("EX-2");
    expect(chips.textContent).toContain("a.txt");
    const inline = toolbar.contains(chips);
    const single = card.style.flexDirection === "row";
    expect(single).toBe(available < 152);
    expect(inline).toBe(available < 184);
    const padding = (box: HTMLElement) => parseFloat(box.style.paddingTop) + parseFloat(box.style.paddingBottom);
    expect(padding(composer)).toBe(single ? 0 : available < 320 ? 2 : 12);
    // Minimum extent from the rendered hierarchy. 32dp toolbar buttons,
    // 28dp chips plus 4dp scroll padding and a 1dp border on either side.
    const line = parseFloat(editor.style.minHeight);
    const controls = 32 + padding(toolbar);
    const body = single ? Math.max(line, controls) : line + controls;
    const minimum = padding(composer) + (single ? 0 : 2) + body + (inline ? 0 : 32 + padding(chips.parentElement!));
    const reserved = parseFloat(history.style.minHeight);
    expect(reserved).toBeGreaterThanOrEqual(Math.min(72, available - 32));
    expect(top + reserved + minimum).toBeLessThanOrEqual(height - Math.max(ime, safe));
  }
  // A parent that already ends at the IME must not pay for it again.
  expect(await keyboard(320, await measure(320))).toBe(height - top - 320);
  await render(createElement(IssueDetail));
  expect(document.getElementById("comments.composer_pill")).toBeTruthy();
  expect(handlers.size).toBe(2);
  expect(useChatDraftsStore.getState().drafts).toEqual({});
  await openIssue();
  const reopened = await measure(safe);
  expect(await keyboard(0, reopened)).toBe(height - top - safe);
  expect(await keyboard(354, reopened)).toBe(height - top - 354);
});

it("keeps the same space when a split moves and the stack resizes with the IME open", async () => {
  await openIssue();
  const text = await composeWithChips();
  const editor = document.querySelector("textarea")!;
  for (const origin of [0, 96, 144]) {
    frame.origin = origin;
    const container = await measure(frame.safe);
    expect(await keyboard(300, container)).toBe(180);
    expect(await keyboard(320, container)).toBe(160);
    expect(await keyboard(320, await measure(320))).toBe(160);
    expect(await keyboard(0, await measure(frame.safe))).toBe(456);
  }
  await keyboard(320, await measure(frame.safe));
  Object.assign(frame, { origin: 196, height: 504, top: 56, safe: 16 });
  await render(createElement(IssueChat));
  const resized = await measure(frame.safe);
  expect(resized - animatedPadding().paddingBottom).toBe(128);
  expect(await keyboard(300, resized)).toBe(148);
  expect(await keyboard(0, resized)).toBe(432);
  expect(document.querySelector("textarea")).toBe(editor);
  expect(editor.value).toBe(text);
  await openIssue();
  expect(await keyboard(320, await measure(frame.safe))).toBe(128);
  expect(position).not.toHaveBeenCalled();
});

it.each(["offline", "unstable"])("scrolls the %s notice with starters and messages", async (state) => {
  availability = state;
  await openIssue();
  const container = await measure(frame.safe);
  for (const populated of [false, true]) {
    const text = await composeWithChips();
    for (const remaining of [160, 100, 143, 144, 319, 320, 160]) {
      expect(await keyboard(frame.height - frame.top - remaining, container)).toBe(remaining);
      const scroll = document.getElementById(populated ? "history" : "scroll")!;
      const viewport = populated ? scroll.parentElement! : scroll;
      const history = viewport.parentElement!;
      expect(scroll.textContent).toContain(populated ? "hello" : "empty.greeting");
      expect(history.textContent?.match(/banners\.offline/g)).toHaveLength(1);
      if (remaining < 320) {
        expect(scroll.textContent).toContain("banners.offline");
        expect(viewport.style.flexGrow).toBe("1");
        expect(history.children).toHaveLength(1);
        expect(parseFloat(history.style.minHeight)).toBe(Math.min(72, remaining - 32));
        // One banner line and 2dp padding on each side.
        const banner = scroll.querySelector(".py-0\\.5");
        expect(banner?.textContent).toContain("banners.offline");
        if (populated) {
          const aboveNotice = listHeight(remaining) - list.contentContainerStyle.paddingBottom - (16 + 4);
          expect(aboveNotice).toBeGreaterThanOrEqual(20 + 10);
        }
      } else {
        expect(scroll.textContent).not.toContain("banners.offline");
      }
      const composer = history.nextElementSibling!;
      expect(composer.querySelector("textarea")?.value).toBe(text);
      expect(composer.querySelector("#chips")?.textContent).toContain("a.txt");
      expect(composer.querySelector("#chips")?.textContent).toContain("EX-2");
      expect((document.getElementById("composer.send") as HTMLButtonElement).disabled).toBe(false);
    }
    if (!populated) await act(async () => document.getElementById("composer.send")!.click());
  }
});

it.each([0, 96])("keeps project chat above the keyboard at window origin %i", async origin => {
  frame.origin = origin;
  if (!origin) position.mockRejectedValueOnce(new Error("E_VIEW_NOT_FOUND"));
  await render(createElement(ProjectDetail));
  const container = await measure(frame.safe);
  expect(await keyboard(320, container)).toBe(160);
  expect(position).not.toHaveBeenCalled();
});

const layoutEvent = (height: number) => ({ nativeEvent: { layout: { height, y: 0 } } });

it.each([38, 52, 74])("moves measured %i dp project tabs with the notice into the transcript", async tabs => {
  availability = "offline";
  await render(createElement(ProjectDetail));
  const container = await measure(frame.safe);
  await act(async () => measureTabs(layoutEvent(tabs)));
  const text = await composeWithChips();
  const editor = document.querySelector("textarea")!;
  for (const remaining of [tabs + 184, tabs + 183, 96, 64, 160, tabs + 184, container]) {
    const ime = frame.height - frame.top - remaining;
    expect(await keyboard(ime, container)).toBe(remaining);
    const scroll = document.getElementById("history")!;
    expect(scroll.contains(document.getElementById("tabs"))).toBe(remaining < tabs + 184);
    expect(scroll.textContent).toContain("hello 11");
    expect(scroll.textContent?.includes("banners.offline")).toBe(remaining < tabs + 320);
    expect(document.querySelectorAll("#tabs")).toHaveLength(1);
    expect(document.querySelector("textarea")).toBe(editor);
    expect(editor.value).toBe(text);
  }
});

// Model the minimum rows from the mounted editor, toolbar and chip placement.
// Feed the resulting inner viewport (not the keyboard container) to FlashList.
function listHeight(available: number) {
  const editor = document.querySelector("textarea")!;
  const send = document.getElementById("composer.send") as HTMLButtonElement;
  const card = editor.parentElement!;
  const composer = card.parentElement!;
  const toolbar = send.parentElement!;
  const history = composer.previousElementSibling as HTMLElement;
  const scroll = document.getElementById("history")!;
  expect(history.contains(scroll)).toBe(true);
  expect(history.style.overflow).toBe("hidden");
  expect(scroll.parentElement!.style.flexGrow).toBe("1");
  expect(composer.style.flexShrink).toBe("1");
  expect(send.disabled).toBe(false);
  const padding = (element: HTMLElement) => parseFloat(element.style.paddingTop) + parseFloat(element.style.paddingBottom);
  const chips = document.getElementById("chips");
  const chipHeight = chips && !toolbar.contains(chips) ? 32 + padding(chips.parentElement!) : 0;
  const controls = 32 + padding(toolbar);
  const single = card.style.flexDirection === "row";
  const border = card.style.borderWidth === "0px" ? 0 : 2;
  const fixed = padding(composer) + border + chipHeight + (single ? 0 : controls);
  const minimum = parseFloat(editor.style.minHeight);
  const reserved = parseFloat(history.style.minHeight);
  const natural = Math.min(parseFloat(editor.style.maxHeight), Math.max(minimum, editor.value.split("\n").length * 20));
  const line = Math.min(natural, available - fixed - reserved);
  expect(line).toBeGreaterThanOrEqual(minimum);
  if (single) expect(line).toBeGreaterThanOrEqual(controls);
  return available - fixed - line;
}

function scrollAt(height: number, y: number, content = 2000) {
  list.onScroll({ nativeEvent: { contentOffset: { y }, contentSize: { height: content }, layoutMeasurement: { height } } });
}

// The navigator and Yoga are native. Apply the header change requested by
// the mounted route, then deliver the resulting local frame to the controller.
async function applyHeaderChange(screen: string, hidden: boolean, ime: number) {
  const tab = screen === "agent";
  if (tab) {
    expect(!!document.querySelector("header")).toBe(!hidden);
  } else {
    expect(navigation.setOptions).toHaveBeenLastCalledWith({ headerShown: !hidden });
    stackHidden = hidden;
    await render(createElement(screen === "comment" ? IssueDetail : screen === "lead" ? ProjectDetail : IssueChat));
  }
  const margin = parseFloat(document.getElementById("keyboard")!.style.marginTop) || 0;
  expect(margin).toBe(hidden ? 24 : 0);
  const top = hidden ? margin : frame.top;
  const localY = tab ? top : margin;
  const height = frame.height - top - (tab ? 0 : frame.safe);
  await act(async () => measureKeyboardView({ nativeEvent: { layout: { y: localY, height } } }));
  const space = await keyboard(ime, height);
  expect(space + top).toBe(frame.height - Math.max(ime, tab ? 0 : frame.safe));
  expect(document.getElementById("keyboard")!.style.marginTop).toBe(hidden ? "24px" : "");
  return space;
}

function chatScreen(screen: string) {
  if (screen === "comment") return createElement(IssueDetail);
  if (screen === "agent") return createElement(ChatTab);
  if (screen === "lead") return createElement(ProjectDetail);
  return createElement(IssueChat);
}

async function openChatDraft(screen: string) {
  if (screen === "side") {
    await openIssue();
    await composeWithChips();
    await act(async () => document.getElementById("composer.send")!.click());
  } else await render(chatScreen(screen));
  if (screen === "lead") await act(async () => measureTabs(layoutEvent(52)));
  return composeWithChips(screen === "comment" ? "comments.composer_pill" : "composer.message");
}

it.each(["comment", "lead", "agent", "side"])("tracks the inner %s viewport during edits, IME frames and split resize", async screen => {
  const comment = screen === "comment";
  const tab = screen === "agent";
  const route = () => chatScreen(screen);
  if (screen === "side") {
    await openIssue();
    await composeWithChips();
    await act(async () => document.getElementById("composer.send")!.click());
  } else {
    await render(route());
  }
  const measureScreen = async (bottom: number) => {
    if (screen === "lead") await act(async () => measureTabs(layoutEvent(52)));
    return measure(bottom, tab ? frame.top : 0);
  };
  const outer = document.getElementById("keyboard")!.parentElement!;
  const bottom = tab ? 72 : parseFloat(outer.style.paddingBottom);
  if (!tab) expect(bottom).toBe(frame.safe);
  let container = await measureScreen(bottom);
  const closed = await keyboard(0, container);
  expect(closed).toBe(frame.height - frame.top - bottom);
  const pill = comment ? "comments.composer_pill" : "composer.message";
  await act(async () => document.getElementById(pill)!.click());
  await act(async () => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  const editor = document.querySelector("textarea")!;
  expect(document.activeElement).toBe(editor);
  await act(async () => host.typeText("first"));
  const scroll = document.getElementById("history")!;
  expect(scroll.querySelectorAll("article")).toHaveLength(comment ? 5 : 12);
  if (comment) expect(scroll.textContent).toContain(issue.description);
  const last = comment ? "Comment 4" : "hello 11";
  expect(scroll.textContent).toContain(last);
  // The project header is fixed only in standard mode.
  const fixed = screen === "lead" ? 52 + 37 : 0;
  let height = listHeight(closed - fixed);
  list.onLayout(layoutEvent(height));
  list.onContentSizeChange(360, 2000);
  scrollAt(height, 2000 - height);
  const draft = "first\nsecond\n".repeat(14) + "last line";
  await act(async () => host.typeText(draft));
  const multiline = listHeight(closed - fixed);
  expect(multiline).toBeLessThan(height);
  list.onLayout(layoutEvent(multiline));
  expect(scrollToEnd).toHaveBeenCalledWith({ animated: false });
  height = multiline;
  await act(async () => document.getElementById("composer.upload_file")!.click());
  await act(async () => {
    const scope = Object.keys(useChatDraftsStore.getState().drafts)[0];
    useMentionDraftStore.getState().toggle({ type: "issue", name: "EX-2", id: "other" }, scope);
  });
  const withChips = listHeight(closed - fixed);
  expect(withChips).toBeLessThan(height);
  list.onLayout(layoutEvent(withChips));
  height = withChips;
  // Do not synthesize bottom offsets after each resize. The list must
  // carry the anchor forward even if native scroll events are coalesced.
  const resize = (available: number) => {
    const next = listHeight(available);
    expect(next).toBeGreaterThan(0);
    scrollToEnd.mockClear();
    list.onLayout(layoutEvent(next));
    expect(scrollToEnd).toHaveBeenCalledTimes(next < height ? 1 : 0);
    height = next;
    expect(document.getElementById("history")).toBe(scroll);
    expect(scroll.textContent).toContain(last);
    expect(document.querySelector("textarea")).toBe(editor);
    expect(editor.value).toBe(draft);
    expect(document.getElementById("chips")?.textContent).toContain("EX-2");
    expect(document.getElementById("chips")?.textContent).toContain("a.txt");
  };
  // Resolve the final line from the actual bubble/card and Markdown props.
  // Body paragraphs use 24dp lines and 12dp spacing, compact ones 20dp and 0.
  const lastRow = scroll.querySelector("article:last-of-type")!;
  for (const space of [160, 152, 151, 100, 99, 64, 60, 44]) {
    const ime = frame.height - frame.top - space;
    const initial = await keyboard(ime, container);
    resize(space < 90 ? await applyHeaderChange(screen, true, ime) : initial);
    const card = lastRow.querySelector(".border-2")!;
    const compact = card.querySelector("[data-compact]")?.getAttribute("data-compact") === "true";
    const bottom = card.classList.contains("pb-1") ? 4 : comment ? 12 : 8;
    const tail = list.contentContainerStyle.paddingBottom + bottom + 2 + (compact ? 0 : 12);
    expect(height - tail).toBeGreaterThanOrEqual(compact ? 20 : 24);
    if (space === 44) {
      await act(async () => document.getElementById("composer.hide_keyboard")!.click());
      expect(dismissKeyboard).toHaveBeenCalled();
      expect(editor.value).toBe(draft);
    }
  }
  await keyboard(0, container);
  resize(await applyHeaderChange(screen, false, 0) - fixed);
  if (tab) container = await measureScreen(0);
  for (const handler of handlers) handler.onStart({ height: 320, progress: 1 });
  for (const progress of [0.125, 0.5, 0.875]) {
    for (const handler of handlers) handler.onMove({ height: 320 * progress, progress });
    const remaining = container - animatedPadding().paddingBottom;
    expect(remaining).toBe(container - progress * (320 - (tab ? 0 : bottom)));
    await act(async () => measureContent!(layoutEvent(remaining)));
    const fixedTabs = screen === "lead" && !scroll.contains(document.getElementById("tabs")) ? 52 : 0;
    const fixedHeader = screen === "lead" && !scroll.textContent?.includes("chat.private") ? 37 : 0;
    resize(remaining - fixedTabs - fixedHeader);
  }
  for (const ime of [320, 384, 410, 350]) {
    const remaining = await keyboard(ime, container);
    expect(remaining).toBe(frame.height - frame.top - ime);
    resize(remaining);
  }
  Object.assign(frame, { height: 520, top: 72, origin: 136, safe: 16 });
  await render(route());
  container = await measureScreen(tab ? 0 : frame.safe);
  expect(container - animatedPadding().paddingBottom).toBe(98);
  await act(async () => measureContent!(layoutEvent(container - animatedPadding().paddingBottom)));
  resize(98);
  expect(await keyboard(350, await measureScreen(350))).toBe(98);
  expect(position).not.toHaveBeenCalled();
  const restored = await keyboard(0, await measureScreen(tab ? 58 : frame.safe));
  expect(restored).toBe(tab ? 390 : 432);
  resize(restored - fixed);
  // Reading older content must survive a resize and asynchronous row growth.
  scrollAt(height, 120);
  scrollToEnd.mockClear();
  list.onContentSizeChange(360, 2070);
  list.onLayout(layoutEvent(height - 40));
  expect(scrollToEnd).not.toHaveBeenCalled();
  if (comment) {
    await act(async () => useReplyTargetStore.getState().setTarget({ commentId: "c4", actorName: "Author", preview: last }));
    expect(document.getElementById("chips")?.textContent).not.toContain("composer.replying_to");
    const short = await keyboard(375, await measureScreen(frame.safe));
    expect(listHeight(short)).toBeGreaterThan(0);
    expect(document.getElementById("chips")?.textContent).toContain("composer.replying_to");
    await act(async () => document.getElementById("composer.send")!.click());
    expect(createComment).toHaveBeenCalledWith({
      content: expect.stringContaining(draft), parentId: "c4", attachmentIds: ["file"],
    });
    expect(createComment.mock.calls[0][0].content).toContain("mention://issue/other");
  }
  await render(null);
  expect(handlers.size).toBe(0);
  if (screen === "side") await openIssue();
  else await render(route());
  expect(await keyboard(0, await measureScreen(tab ? 58 : frame.safe))).toBe(restored);
  expect(await keyboard(320, await measureScreen(tab ? 0 : frame.safe))).toBe(128);
});

it("follows a previously fitting timeline and ignores scroll events from a pending resize", async () => {
  await render(createElement(IssueDetail));
  list.onLayout(layoutEvent(420));
  list.onContentSizeChange(360, 380);
  list.onLayout(layoutEvent(280));
  expect(scrollToEnd).toHaveBeenCalledTimes(1);
  scrollAt(280, 100, 380);
  scrollAt(200, 100, 380);
  list.onLayout(layoutEvent(200));
  expect(scrollToEnd).toHaveBeenCalledTimes(2);
  list.onContentSizeChange(360, 800);
  list.onLayout(layoutEvent(180));
  expect(scrollToEnd).toHaveBeenCalledTimes(2);
});

it.each([1840, 120])("keeps the last positive timeline anchor at y=%i across zero height", async y => {
  await render(createElement(IssueDetail));
  list.onLayout(layoutEvent(160));
  list.onContentSizeChange(360, 2000);
  scrollAt(160, y);
  list.onContentSizeChange(360, 0);
  list.onLayout(layoutEvent(0));
  scrollAt(0, 0, 0);
  list.onContentSizeChange(360, 0);
  list.onLayout(layoutEvent(80));
  list.onLayout(layoutEvent(64));
  expect(scrollToEnd).toHaveBeenCalledTimes(y === 1840 ? 2 : 0);
  if (y === 1840) expect(scrollToEnd).toHaveBeenLastCalledWith({ animated: false });
});

it.each([1488, 120])("follows only an actual chat append near the end at y=%i", async y => {
  await render(createElement(ChatTab));
  expect(list.maintainVisibleContentPosition.autoscrollToBottomThreshold).toBeUndefined();
  list.onLayout(layoutEvent(160));
  scrollAt(160, y, 2028);
  for (const height of [300, 420, 460, 480]) list.onLayout(layoutEvent(height));
  await render(createElement(ChatTab));
  expect(scrollToEnd).not.toHaveBeenCalled();
  messageCount++;
  await render(createElement(ChatTab));
  expect(scrollToEnd).toHaveBeenCalledTimes(y === 1488 ? 1 : 0);
  if (y === 1488) expect(scrollToEnd).toHaveBeenCalledWith({ animated: true });
});

it.each([true, false])("keeps a pinned comment through card reflow (content first=%s)", async contentFirst => {
  await render(createElement(IssueDetail));
  const container = await measure(frame.safe);
  await keyboard(380, container);
  list.onLayout(layoutEvent(68));
  scrollAt(68, 1932);
  // Restore the stacked layout and the taller final paragraph in one commit.
  await keyboard(328, container);
  if (contentFirst) list.onContentSizeChange(360, 2024);
  list.onLayout(layoutEvent(72));
  if (!contentFirst) list.onContentSizeChange(360, 2024);
  expect(scrollToEnd).toHaveBeenCalledWith({ animated: false });
});

it.each(["agent", "side", "lead"])("keeps the timed answer and connection notice readable in %s", async screen => {
  timedReply = true;
  availability = "offline";
  frame.origin = 96;
  const tab = screen === "agent";
  if (tab) frame.top = 72;
  if (screen === "side") {
    await openIssue();
    await composeWithChips();
    await act(async () => document.getElementById("composer.send")!.click());
  } else await render(createElement(tab ? ChatTab : ProjectDetail));
  if (screen === "lead") await act(async () => measureTabs(layoutEvent(52)));
  const draft = await composeWithChips();
  const editor = document.querySelector("textarea")!;
  for (const status of ["offline", "unstable"]) {
    availability = status;
    await render(createElement(tab ? ChatTab : screen === "side" ? IssueChat : ProjectDetail));
    const container = await measure(tab ? 0 : frame.safe, tab ? frame.top : 0);
    for (const space of [99, 100, 160, 44]) {
      const ime = frame.height - frame.top - space;
      const initial = await keyboard(ime, container);
      const available = space === 44 ? await applyHeaderChange(screen, true, ime) : initial;
      const inner = listHeight(available);
      list.onLayout(layoutEvent(inner));
      const last = document.querySelector("#history article:last-of-type")!;
      const paragraph = last.querySelector('[data-compact="true"]')!;
      expect(paragraph.textContent).toContain("hello 11");
      expect(paragraph.parentElement!.classList.contains("gap-0.5")).toBe(true);
      const caption = last.querySelector(".text-xs")!;
      expect(caption.textContent).toContain("elapsed.replied");
      expect(caption.classList.contains("mt-1")).toBe(false);
      const notice = last.nextElementSibling!;
      expect(notice.textContent).toContain(status === "offline" ? "banners.offline" : "banners.offline_unstable");
      expect(notice.classList.contains("py-0.5")).toBe(true);
      expect(notice.classList.contains("mb-1.5")).toBe(false);
      const tail = list.contentContainerStyle.paddingBottom + 2 + 16 + (16 + 4);
      expect(inner - tail).toBeGreaterThanOrEqual(20);
      expect(document.querySelector("textarea")).toBe(editor);
      expect(editor.value).toBe(draft);
    }
    await keyboard(0, container);
    await applyHeaderChange(screen, false, 0);
  }
});

it.each(["comment", "agent"])("keeps the %s anchor when the width alone changes", async screen => {
  await render(createElement(screen === "comment" ? IssueDetail : ChatTab));
  const resize = (width: number) => list.onLayout({ nativeEvent: { layout: { y: 0, height: 160, width } } });
  for (const order of ["content-first", "layout-first", "user-scroll"]) {
    resize(360);
    list.onContentSizeChange(360, 2000);
    scrollAt(160, 1840);
    scrollToEnd.mockClear();
    if (order !== "content-first") resize(250);
    if (order === "user-scroll") scrollAt(160, 120);
    list.onContentSizeChange(250, 2000);
    list.onContentSizeChange(250, 2020);
    if (order === "content-first") resize(250);
    expect(scrollToEnd.mock.calls).toEqual(order === "user-scroll" ? [] : [[{ animated: false }]]);
    scrollAt(160, order === "user-scroll" ? 120 : 1860, 2020);
    scrollToEnd.mockClear();
    list.onContentSizeChange(250, 2120);
    expect(scrollToEnd.mock.calls).toEqual(order === "user-scroll" ? [] : [[{ animated: false }]]);
  }
});

it.each([1868, 120])("follows same-ID chat growth only while pinned at y=%i", async offset => {
  await render(createElement(ChatTab));
  list.onLayout(layoutEvent(160));
  list.onContentSizeChange(360, 2028);
  scrollAt(160, offset, 2028);
  scrollAt(160, offset, 2128);
  list.onContentSizeChange(360, 2128);
  expect(scrollToEnd.mock.calls).toEqual(offset === 1868 ? [[{ animated: false }]] : []);
});

it.each(["resolve", "reject"] as const)("preserves a newer reply when the first request settles (%s)", async outcome => {
  await render(createElement(IssueDetail));
  const select = (commentId: string) => act(async () => {
    useReplyTargetStore.getState().setTarget({ commentId, actorName: "Author", preview: commentId });
  });
  const send = () => act(async () => document.getElementById("composer.send")!.click());
  const request = Promise.withResolvers<void>();
  createComment.mockReturnValueOnce(request.promise);
  await select("c4");
  await act(async () => host.typeText("first reply"));
  await send();
  expect(createComment).toHaveBeenCalledWith(expect.objectContaining({ parentId: "c4", content: "first reply" }));
  await select("c3");
  await act(async () => host.typeText("second reply"));
  await act(async () => document.getElementById("composer.upload_file")!.click());
  await act(async () => useMentionDraftStore.getState().toggle({ type: "issue", id: "other", name: "EX-2" }));
  await act(async () => request[outcome]());
  expect(document.querySelector("textarea")?.value).toBe("second reply");
  expect(useReplyTargetStore.getState().target?.commentId).toBe("c3");
  await send();
  expect(createComment).toHaveBeenCalledTimes(2);
  expect(createComment.mock.lastCall?.[0]).toEqual({
    parentId: "c3", content: "[EX-2](mention://issue/other) second reply", attachmentIds: ["file"],
  });
  expect(useReplyTargetStore.getState().target).toBeNull();
});

it.each(["offline", "unstable"] as const)("fits the queued line, caption and %s notice at 90dp", async state => {
  const { ChatMessageList } = await import("@/components/chat/chat-message-list");
  const { OfflineBanner } = await import("@/components/chat/offline-banner");
  await render(createElement(ChatMessageList, {
    layout: "singleRow", messages: [], loading: false, hasSessions: true, agent: null, onPickPrompt: vi.fn(),
    queuedMessages: [{ task_id: "waiting", content: "queued follow-up", attachments: [] }],
    availability: state, historyFooter: createElement(OfflineBanner, { compact: true, availability: state }),
  }));
  const footer = document.getElementById("history")!.lastElementChild!;
  const body = footer.querySelector('[data-compact="true"]')!;
  expect(body.textContent).toBe("queued follow-up");
  const bubble = body.parentElement!;
  expect(bubble.classList.contains("pb-0")).toBe(true);
  expect(bubble.classList.contains("border-0")).toBe(true);
  expect(bubble.parentElement!.classList.contains("gap-0.5")).toBe(true);
  expect(bubble.nextElementSibling!.querySelector(".text-xs")?.textContent).toBe("status.queued");
  expect(footer.classList.contains("gap-0")).toBe(true);
  expect(footer.lastElementChild!.classList.contains("py-0.5")).toBe(true);
  expect(footer.lastElementChild!.textContent).toContain("banners.offline");
  const tail = list.contentContainerStyle.paddingBottom + 2 + 16 + (16 + 4);
  expect(90 - 32 - tail).toBeGreaterThanOrEqual(20);
});

it.each(["new data", "image layout", "earlier image", "unchanged row", "replacement"])("handles %s across a tail ID change", async update => {
  const { ChatMessageList } = await import("@/components/chat/chat-message-list");
  const draw = (id: string, content: string) => render(createElement(ChatMessageList, {
    messages: [{ id, content, chat_session_id: "chat", role: "user", task_id: null, created_at: "2026-01-01" }],
    loading: false, hasSessions: true, agent: null, onPickPrompt: vi.fn(),
  }));
  await draw(update === "replacement" ? "previous" : "optimistic-1", "original");
  list.onLayout(layoutEvent(160));
  list.onContentSizeChange(360, 2028);
  scrollAt(160, 1868, 2028);
  getLayout.mockReturnValue({ y: 1900, height: 100 });
  await draw("confirmed", "original");
  expect(scrollToEnd).not.toHaveBeenCalled();
  if (update === "new data") await draw("confirmed", "longer message".repeat(20));
  if (update === "image layout") getLayout.mockReturnValue({ y: 1900, height: 200 });
  if (update === "earlier image" || update === "replacement") getLayout.mockReturnValue({ y: 2000, height: 100 });
  list.onContentSizeChange(360, 2128);
  const follow = update !== "unchanged row" && update !== "replacement";
  expect(scrollToEnd.mock.calls).toEqual(follow ? [[{ animated: false }]] : []);
});

it.each([
  { screen: "lead", height: 568, single: false, tabsInside: false },
  { screen: "lead", height: 568, single: true, tabsInside: true, resized: true },
  { screen: "lead", height: 352, single: false, tabsInside: true },
  { screen: "lead", height: 232, single: true, tabsInside: true },
  { screen: "agent", height: 568, single: false, tabsInside: false },
  { screen: "agent", height: 280, single: true, tabsInside: false },
])("restores $screen from an IME-first outer frame at $height dp, single row $single", async test => {
  const { screen, height, single, tabsInside } = test;
  const focused = vi.spyOn(await import("expo-router"), "useIsFocused");
  const tab = screen === "agent";
  const draw = () => render(createElement(tab ? ChatTab : ProjectDetail));
  try {
    frame.height = height;
    await draw();
    if (!tab) await act(async () => measureTabs(layoutEvent(74)));
    const draft = await composeWithChips();
    const ime = height - frame.top - 44;
    keyboardEventsOnly(ime);
    const container = await measure(tab ? 0 : frame.safe, tab ? frame.top : 0);
    expect(await keyboard(ime, container)).toBe(44);
    await applyHeaderChange(screen, true, ime);
    if (test.resized) {
      // The native window already ends at the keyboard. Its measured
      // outer height includes the 64 dp reclaimed from the stack title.
      await act(async () => measureKeyboardView({ nativeEvent: { layout: { y: 24, height: 108 } } }));
    }
    focused.mockReturnValue(false);
    stackHidden = false;
    await draw();
    keyboardEventsOnly(0);
    focused.mockReturnValue(true);
    await draw();
    const editor = document.querySelector("textarea")!;
    expect(editor.value).toBe(draft);
    expect(editor.style.maxHeight).toBe(single ? "32px" : "140px");
    expect(!!document.querySelector("#history #tabs")).toBe(tabsInside);
    expect(measureInner).toHaveBeenCalledOnce();
    if (test.resized) {
      expect(document.getElementById("keyboard")!.style.marginTop).toBe("24px");
      const [receive] = measureInner.mock.lastCall!;
      await act(async () => receive(0, 0, 360, 520));
      expect(editor.style.maxHeight).toBe("140px");
      expect(document.getElementById("keyboard")!.style.marginTop).toBe("");
    }
  } finally {
    focused.mockRestore();
  }
});

it.each(["lead", "agent"].flatMap(screen =>
  ["grow", "shrink", "shrink to the previous IME edge"].map(direction => ({ screen, direction })),
))("uses the latest split bounds on $screen after $direction without a measurement reply", async ({ screen, direction }) => {
  const focused = vi.spyOn(await import("expo-router"), "useIsFocused");
  const tab = screen === "agent";
  const draw = () => render(createElement(tab ? ChatTab : ProjectDetail));
  const short = frame.top + 144 + (tab ? 72 : frame.safe);
  const growing = direction === "grow";
  try {
    frame.height = growing ? short : 568;
    if (direction === "shrink to the previous IME edge") {
      const nextIme = short - frame.top - 52;
      frame.height = short - (tab ? 0 : frame.safe) + nextIme;
    }
    await draw();
    if (!tab) await act(async () => measureTabs(layoutEvent(52)));
    const draft = await composeWithChips();
    await keyboard(0, await measure(tab ? 72 : frame.safe, tab ? frame.top : 0));
    const ime = frame.height - frame.top - 44;
    keyboardEventsOnly(ime);
    await keyboard(ime, await measure(tab ? 0 : frame.safe, tab ? frame.top : 0));
    await applyHeaderChange(screen, true, ime);
    Object.assign(frame, { height: growing ? 568 : short, origin: 136 });
    await draw();
    const nextIme = frame.height - frame.top - 52;
    keyboardEventsOnly(nextIme);
    await applyHeaderChange(screen, true, nextIme);
    focused.mockReturnValue(false);
    stackHidden = false;
    await draw();
    keyboardEventsOnly(0);
    focused.mockReturnValue(true);
    await draw();
    const editor = document.querySelector("textarea")!;
    expect(editor.value).toBe(draft);
    expect(editor.style.maxHeight).toBe(growing ? "140px" : "32px");
    expect(!!document.querySelector("#history #tabs")).toBe(!tab && !growing);
    expect(measureInner).toHaveBeenCalledOnce();
  } finally {
    focused.mockRestore();
  }
});

it.each(["lead", "comment", "agent", "side"].flatMap(screen =>
  [
    { change: "split at IME edge", shrink: true },
    { change: "split then taller IME", shrink: true, delta: 8 },
    { change: "split then shorter IME", shrink: true, delta: -8 },
    { change: "native resize after split", shrink: false },
    { change: "native resize without inner event", shrink: false },
  ].map(test => ({ screen, ...test })),
))("restores $screen after $change with no measurement reply", async ({ screen, change, shrink, delta }) => {
  const focused = vi.spyOn(await import("expo-router"), "useIsFocused");
  const tab = screen === "agent";
  const draw = () => render(chatScreen(screen));
  const bottom = tab ? 0 : frame.safe;
  const closedBottom = tab ? 72 : frame.safe;
  frame.top = tab ? 73 : 88;
  const short = frame.top + 144 + closedBottom;
  const finalIme = short - frame.top - (shrink ? 52 : 44);
  frame.height = shrink ? short - bottom + finalIme : short;
  try {
    const draft = await openChatDraft(screen);
    await keyboard(0, await measure(closedBottom, tab ? frame.top : 0));
    const ime = frame.height - frame.top - (shrink ? 52 : 44);
    keyboardEventsOnly(ime);
    await keyboard(ime, await measure(bottom, tab ? frame.top : 0));
    const inner = await applyHeaderChange(screen, true, ime);
    Object.assign(frame, { height: shrink ? short : 360, origin: 136 });
    await draw();
    if (shrink) {
      // The split and keyboard shrink equally. Fabric can omit the unchanged inner frame.
      keyboardEventsOnly(finalIme);
      const height = short - bottom - 24;
      await act(async () => measureKeyboardView({ nativeEvent: { layout: { y: 24, height } } }));
      expect(height - animatedPadding().paddingBottom).toBe(inner);
      // Only the child changes when the keyboard switches height in this split.
      if (delta) {
        expect(await keyboard(finalIme + delta, height)).toBe(inner - delta);
      }
    } else {
      // A larger split restores the title before adjustResize removes the padding.
      const height = frame.height - bottom - 24;
      await act(async () => measureKeyboardView({ nativeEvent: { layout: { y: 24, height } } }));
      await keyboard(ime, height);
      const available = await applyHeaderChange(screen, false, ime);
      expect(await measure(ime, tab ? frame.top : 0)).toBe(available);
      expect(animatedPadding().paddingBottom).toBe(0);
      if (change === "native resize after split") await keyboard(ime, available);
    }
    focused.mockReturnValue(false);
    stackHidden = false;
    await draw();
    keyboardEventsOnly(0);
    focused.mockReturnValue(true);
    await draw();
    const editor = document.querySelector("textarea")!;
    expect(measureInner).toHaveBeenCalledOnce();
    expect(editor.value).toBe(draft);
    expect(editor.style.maxHeight).toBe(shrink ? "32px" : "140px");
    expect(!!document.getElementById("composer.hide_keyboard")).toBe(shrink);
    expect(!!document.querySelector("#history #tabs")).toBe(screen === "lead" && shrink);
    expect(document.getElementById("keyboard")!.style.marginTop).toBe("");
  } finally {
    focused.mockRestore();
  }
});

const splitMoves = [
  { start: 368, delta: 0, delivery: "early" },
  { start: 352, delta: 0, delivery: "early" },
  { start: 368, delta: 8, delivery: "early" },
  { start: 368, delta: 0, delivery: "at focus" },
  { start: 368, delta: 0, delivery: "after focus" },
  { start: 368, delta: 0, delivery: "two moves" },
  { start: 352, delta: 0, delivery: "two moves" },
];

it.each(["lead", "comment", "agent", "side"].flatMap(screen =>
  [true, false].flatMap(cold => splitMoves.map(move => ({ screen, cold, ...move }))),
))("restores $screen after moving a system-resized split from $start, IME delta $delta, $delivery, cold $cold", async ({
  screen, start, delta, delivery, cold,
}) => {
  const focused = vi.spyOn(await import("expo-router"), "useIsFocused");
  const tab = screen === "agent";
  const draw = () => render(chatScreen(screen));
  const finalIme = tab ? 172 : 124;
  Object.assign(frame, { top: tab ? 73 : 88, height: start, origin: 136 });
  try {
    const draft = await openChatDraft(screen);
    const y = tab ? frame.top : 0;
    if (!cold) await keyboard(0, await measure(tab ? 72 : frame.safe, y));
    // Android resizes both rectangles directly, before the divider moves.
    const heights = delivery === "two moves" ? [start, (start + 360) / 2, 360] : [start, 360];
    for (const height of heights) {
      const ime = height === start ? finalIme - delta : finalIme;
      if (delivery === "early" || delivery === "two moves") frame.height = height;
      await draw();
      keyboardEventsOnly(ime);
      const outer = height - frame.top - ime;
      await act(async () => measureKeyboardView({ nativeEvent: { layout: { y, height: outer } } }));
      expect(animatedPadding().paddingBottom).toBe(0);
      await act(async () => measureContent!(layoutEvent(outer)));
    }
    expect(document.querySelector("textarea")!.style.maxHeight).toBe("32px");
    focused.mockReturnValue(false);
    await draw();
    keyboardEventsOnly(0);
    // Only the controller's window sample catches up. Neither view fires again.
    if (delivery === "at focus") frame.height = 360;
    focused.mockReturnValue(true);
    await draw();
    expect(measureInner).toHaveBeenCalledOnce();
    if (delivery === "after focus") {
      frame.height = 360;
      await draw();
      expect(measureInner).toHaveBeenCalledOnce();
      const [stale] = measureInner.mock.calls[0];
      await act(async () => stale(0, 0, 360, 120));
    }
    const editor = document.querySelector("textarea")!;
    expect(editor.value).toBe(draft);
    expect(editor.style.maxHeight).toBe("140px");
    expect(document.getElementById("composer.hide_keyboard")).toBeNull();
    expect(document.querySelector("#history #tabs")).toBeNull();
    expect(document.getElementById("keyboard")!.style.marginTop).toBe("");
    if (tab) expect(document.querySelector("header")).toBeTruthy();
  } finally {
    focused.mockRestore();
  }
});

it.each(["lead", "comment", "agent", "side"].flatMap(screen =>
  ["early", "between", "late", "IME first", "window first"].map(order => ({ screen, order })),
))("keeps the confirmed $screen split with $order delivery and no closed seed", async ({ screen, order }) => {
  const focused = vi.spyOn(await import("expo-router"), "useIsFocused");
  const draw = () => render(chatScreen(screen));
  const tab = screen === "agent";
  const ime = tab ? 172 : 124;
  const y = tab ? 73 : 0;
  const start = order === "IME first" ? 368 : order === "window first" ? 352 : 360;
  const deliver = async (height: number) => {
    frame.height = height;
    await draw();
  };
  const outer = (height: number) => act(async () => measureKeyboardView({
    nativeEvent: { layout: { y, height: height - frame.top - ime } },
  }));
  const inner = (height: number) => act(async () => measureContent!(layoutEvent(height - frame.top - ime)));
  try {
    Object.assign(frame, { height: start, top: tab ? 73 : 88, origin: 136 });
    const draft = await openChatDraft(screen);
    keyboardEventsOnly(ime + start - 360);
    await outer(360);
    await inner(360);
    if (start === 360) {
      if (order === "early") await deliver(352);
      await outer(352);
      if (order === "between") await deliver(352);
      await inner(352);
      if (order === "late") await deliver(352);
      await deliver(360);
      await outer(360);
      await inner(360);
    } else {
      // The two deltas cancel. Neither view delivers another layout.
      if (order === "IME first") keyboardEventsOnly(ime);
      await deliver(360);
      if (order === "window first") keyboardEventsOnly(ime);
    }
    focused.mockReturnValue(false);
    await draw();
    keyboardEventsOnly(0);
    focused.mockReturnValue(true);
    await draw();
    expect(measureInner).toHaveBeenCalledOnce();
    const editor = document.querySelector("textarea")!;
    expect(editor.value).toBe(draft);
    expect(editor.style.maxHeight).toBe("140px");
    expect(document.getElementById("composer.hide_keyboard")).toBeNull();
    expect(document.querySelector("#history #tabs")).toBeNull();
    expect(document.getElementById("keyboard")!.style.marginTop).toBe("");
  } finally {
    focused.mockRestore();
  }
});

it.each(["lead", "comment", "agent", "side"].flatMap(screen => {
  const threshold = screen === "agent" ? 235 : 260;
  return [
    [threshold, 360], [threshold - 1, 360], [224, 360], [360, 224, 360], [224, 400],
  ].map(windows => ({ screen, windows }));
}))("restores $screen across $windows before any measurement reply", async ({ screen, windows }) => {
  const focused = vi.spyOn(await import("expo-router"), "useIsFocused");
  const draw = () => render(chatScreen(screen));
  const tab = screen === "agent";
  const ime = tab ? 172 : 124;
  const y = tab ? 73 : 0;
  Object.assign(frame, { height: 368, top: tab ? 73 : 88, origin: 136 });
  try {
    const draft = await openChatDraft(screen);
    await keyboard(0, await measure(tab ? 72 : frame.safe, y));
    keyboardEventsOnly(ime);
    // Both layouts move before the controller reports the new window.
    for (const height of [368, 360]) {
      const inner = height - frame.top - ime;
      await act(async () => measureKeyboardView({ nativeEvent: { layout: { y, height: inner } } }));
      await act(async () => measureContent!(layoutEvent(inner)));
    }
    focused.mockReturnValue(false);
    await draw();
    keyboardEventsOnly(0);
    focused.mockReturnValue(true);
    await draw();
    expect(measureInner).toHaveBeenCalledOnce();
    const editor = document.querySelector("textarea")!;
    for (const height of windows) {
      frame.height = height;
      await draw();
      const short = height < 360;
      expect(editor.style.maxHeight).toBe(short ? "32px" : "140px");
      expect(!!document.getElementById("composer.hide_keyboard")).toBe(short);
      expect(!!document.querySelector("#history #tabs")).toBe(short && screen === "lead");
      if (tab) expect(!!document.querySelector("header")).toBe(height >= 235);
    }
    expect(document.getElementById("keyboard")!.style.marginTop).toBe("");
    expect(editor.value).toBe(draft);
    // A matching edge resolves the visit immediately. A different expansion
    // gets a fresh read, but already uses the larger window.
    const matched = frame.height === 360;
    expect(measureInner).toHaveBeenCalledTimes(matched ? 2 : 3);
    for (const [stale] of measureInner.mock.calls.slice(0, 2)) {
      await act(async () => stale(0, 0, 360, 120));
      expect(editor.style.maxHeight).toBe("140px");
    }
  } finally {
    focused.mockRestore();
  }
});

it.each(["retained", "blurred", "focused"].flatMap(session =>
  ["window", "reply"].map(delivery => ({ session, delivery })),
))("uses the current Agent split after a stale $delivery, session $session", async ({ session, delivery }) => {
  const focused = vi.spyOn(await import("expo-router"), "useIsFocused");
  const { useChatSessionPickerStore: picker } = await import("@/data/stores/chat-session-picker-store");
  const draw = () => render(chatScreen("agent"));
  const secondDraft = "second\n".repeat(12);
  const select = () => act(async () => {
    useChatDraftsStore.getState().setDraft("second", secondDraft);
    useMentionDraftStore.getState().toggle({ type: "issue", name: "EX-9", id: "next" }, "second");
    picker.getState().requestSelect("second");
  });
  try {
    Object.assign(frame, { height: 368, top: 73, origin: 136 });
    const draft = await openChatDraft("agent");
    await keyboard(0, await measure(72, 73));
    keyboardEventsOnly(172);
    for (const height of [123, 115]) {
      await act(async () => measureKeyboardView({ nativeEvent: { layout: { y: 73, height } } }));
      await act(async () => measureContent!(layoutEvent(height)));
    }
    focused.mockReturnValue(false);
    await draw();
    keyboardEventsOnly(0);
    if (session === "blurred") await select();
    focused.mockReturnValue(true);
    await draw();
    expect(measureInner).toHaveBeenCalledOnce();
    const [reply] = measureInner.mock.calls[0];
    if (session === "focused") await select();
    if (delivery === "reply") await act(async () => reply(0, 0, 360, 264));
    else {
      frame.height = 360;
      await draw();
    }
    if (session === "focused") expect(document.querySelector("textarea")!.style.maxHeight).toBe("32px");
    frame.height = 224;
    await draw();
    const editor = document.querySelector("textarea")!;
    expect(editor.value).toBe(session === "retained" ? draft : secondDraft);
    expect(editor.style.maxHeight).toBe("32px");
    expect(document.getElementById("composer.hide_keyboard")).toBeTruthy();
    expect(document.querySelector("header")).toBeNull();
    expect(document.getElementById("keyboard")!.style.marginTop).toBe("24px");
  } finally {
    picker.getState().reset();
    focused.mockRestore();
  }
});

it.each(["layout", "reply", "reopen", "leave"])("retires a pending Lead window after a newer %s", async change => {
  const focused = vi.spyOn(await import("expo-router"), "useIsFocused");
  const draw = () => render(chatScreen("lead"));
  frame.height = 368;
  try {
    await openChatDraft("lead");
    await keyboard(0, await measure(frame.safe));
    keyboardEventsOnly(124);
    for (const height of [156, 148]) {
      await act(async () => measureKeyboardView(layoutEvent(height)));
      await act(async () => measureContent!(layoutEvent(height)));
    }
    focused.mockReturnValue(false);
    await draw();
    keyboardEventsOnly(0);
    focused.mockReturnValue(true);
    await draw();
    const [reply] = measureInner.mock.calls[0];
    if (change === "layout") await act(async () => measureContent!(layoutEvent(120)));
    if (change === "reply") await act(async () => reply(0, 0, 360, 120));
    if (change === "reopen") {
      keyboardEventsOnly(124);
      keyboardEventsOnly(0);
    }
    if (change === "leave") {
      focused.mockReturnValue(false);
      await draw();
      focused.mockReturnValue(true);
    }
    frame.height = 360;
    await draw();
    await act(async () => reply(0, 0, 360, 248));
    expect(document.querySelector("textarea")!.style.maxHeight).toBe("32px");
    expect(document.querySelector("#history #tabs")).toBeTruthy();
  } finally {
    focused.mockRestore();
  }
});

it.each(["same window", "native IME resize", "shorter split", "larger inset", "newer layout", "new window"])("restores the Lead draft on focus with %s", async change => {
  const focused = vi.spyOn(await import("expo-router"), "useIsFocused");
  try {
    if (change === "larger inset") frame.height = 368;
    await render(createElement(ProjectDetail));
    await act(async () => measureTabs(layoutEvent(52)));
    const container = await measure(frame.safe);
    const draft = await composeWithChips();
    const ime = frame.height - frame.top - 44;
    await keyboard(ime, container);
    await applyHeaderChange("lead", true, ime);
    if (change === "native IME resize") {
      const height = frame.height - ime - 24;
      await act(async () => measureKeyboardView({ nativeEvent: { layout: { y: 24, height } } }));
    }
    const editor = document.querySelector("textarea")!;
    const scrollingTabs = () => !!document.querySelector("#history #tabs");
    expect(editor.style.maxHeight).toBe("32px");
    expect(scrollingTabs()).toBe(true);
    focused.mockReturnValue(false);
    stackHidden = false;
    await render(createElement(ProjectDetail));
    keyboardEventsOnly(0);
    if (change === "larger inset") frame.safe = 56;
    focused.mockReturnValue(true);
    await render(createElement(ProjectDetail));
    // No fresh layout or native measurement has arrived.
    expect(editor.style.maxHeight).toBe("140px");
    expect(scrollingTabs()).toBe(change === "larger inset");
    expect(measureInner).toHaveBeenCalledOnce();
    const [receive] = measureInner.mock.lastCall!;
    if (change === "new window") {
      Object.assign(frame, { height: 392, top: 96, safe: 56 });
      await render(createElement(ProjectDetail));
      expect(measureInner).toHaveBeenCalledTimes(2);
      await act(async () => receive(0, 0, 360, 120));
      expect(editor.style.maxHeight).toBe("140px");
      const [current] = measureInner.mock.lastCall!;
      await act(async () => current(0, 0, 250, 144));
      expect(editor.style.maxHeight).toBe("32px");
    }
    if (change === "shorter split") {
      await act(async () => measureTabs(layoutEvent(74)));
      await act(async () => receive(0, 0, 250, 240));
      expect(scrollingTabs()).toBe(true);
      expect(editor.style.maxHeight).toBe("140px");
    }
    if (change === "newer layout") {
      await act(async () => measureContent!(layoutEvent(120)));
      await act(async () => receive(0, 0, 360, 456));
      expect(editor.style.maxHeight).toBe("32px");
      expect(scrollingTabs()).toBe(true);
    }
    expect(editor.value).toBe(draft);
    expect(document.getElementById("chips")!.textContent).toContain("EX-2");
    expect(document.getElementById("chips")!.textContent).toContain("a.txt");
  } finally {
    focused.mockRestore();
  }
});

it.each(["comment", "agent"].flatMap(screen =>
  ["large layout", "IME closed", "IME open"].map(event => ({ screen, event })),
))("resumes the retained $screen after $event without another layout", async ({ screen, event }) => {
  const focused = vi.spyOn(await import("expo-router"), "useIsFocused");
  const draw = () => render(createElement(screen === "agent" ? ChatTab : IssueDetail));
  try {
    await draw();
    const container = await measure(screen === "agent" ? 0 : frame.safe, screen === "agent" ? frame.top : 0);
    await keyboard(436, container);
    await applyHeaderChange(screen, true, 436);
    focused.mockReturnValue(false);
    stackHidden = false;
    await draw();
    if (event !== "IME open") keyboardEventsOnly(0);
    if (event === "large layout") await act(async () => measureContent!(layoutEvent(456)));
    navigation.setOptions.mockClear();
    focused.mockReturnValue(true);
    await draw();
    const hidden = event === "IME open";
    expect(document.getElementById("keyboard")!.style.marginTop).toBe(hidden ? "24px" : "");
    if (screen === "agent") expect(!!document.querySelector("header")).toBe(!hidden);
    else expect(navigation.setOptions.mock.calls).toEqual(hidden ? [[{ headerShown: false }]] : []);
  } finally {
    focused.mockRestore();
  }
});

it.each(["layout", "content"].flatMap(first =>
  [false, true].map(changeMode => ({ first, changeMode })),
))("starts a fresh split after an equal-height activity merge, $first first, mode change $changeMode", async ({ first, changeMode }) => {
  const { TimelineList } = await import("@/components/issue/timeline-list");
  const activity = {
    type: "activity" as const, action: "task_completed", actor_type: "agent", actor_id: "one",
    created_at: "2026-01-06T00:00:00Z", id: "a1",
  };
  const draw = (entries: typeof activity[], layout: "standard" | "compact" = "compact") => render(createElement(TimelineList, {
    issue, entries, layout, timelineLoading: false, refreshing: false, onRefresh: vi.fn(),
  }));
  const resize = (width: number) => list.onLayout({ nativeEvent: { layout: { width, y: 0, height: 160 } } });
  await draw([activity]);
  resize(360);
  list.onContentSizeChange(328, 2000);
  scrollAt(160, 1840);
  const merged = [activity, { ...activity, id: "a2" }];
  await draw(merged);
  expect(list.data).toHaveLength(1);
  expect(scrollToEnd).not.toHaveBeenCalled();
  if (changeMode) {
    const snapshot = list.data;
    await draw(merged, "standard");
    expect(list.data).toBe(snapshot);
    expect(list.contentContainerStyle.paddingBottom).toBe(16);
    list.onContentSizeChange(328, 2016);
    expect(scrollToEnd).toHaveBeenCalledOnce();
    scrollAt(160, 1856, 2016);
    scrollToEnd.mockClear();
  }
  const start = changeMode ? 2016 : 2000;
  if (first === "layout") resize(250);
  list.onContentSizeChange(218, start + 20);
  if (first === "content") resize(250);
  expect(scrollToEnd).toHaveBeenCalledOnce();
  scrollAt(160, start + 20 - 160, start + 20);
  list.onContentSizeChange(218, start + 120);
  expect(scrollToEnd).toHaveBeenCalledTimes(2);
});

it.each(["pinned", "expand", "prepend", "drag"])("preserves a split decision across a composer transition after %s", async change => {
  const { TimelineList } = await import("@/components/issue/timeline-list");
  let entries = comments.map(entry => ({
    ...entry, type: "comment" as const, actor_type: "member", actor_id: "owner",
    resolved_at: entry.id === "c4" ? "2026-01-10" : null,
  }));
  const draw = (layout: "standard" | "compact") => render(createElement(TimelineList, {
    issue, entries, layout, timelineLoading: false, refreshing: false, onRefresh: vi.fn(),
  }));
  const resize = (width: number) => list.onLayout({ nativeEvent: { layout: { width, y: 0, height: 160 } } });
  await draw("standard");
  resize(360);
  list.onContentSizeChange(328, 2000);
  scrollAt(160, 1840);
  resize(250);
  if (change === "expand") await act(async () => document.getElementById("resolved.a11y_folded")!.click());
  if (change === "prepend") entries = [{ ...entries[0], id: "earlier" }, ...entries];
  if (change === "drag") scrollAt(160, 120);
  await draw("compact");
  // Bottom feedback cannot restore eligibility for a cancelled width pair.
  scrollAt(160, 1840);
  list.onContentSizeChange(218, 2020);
  list.onContentSizeChange(218, 2120);
  expect(scrollToEnd).toHaveBeenCalledTimes(change === "pinned" ? 2 : 0);
});

it.each(["prepend", "expand before measurement", "expand after measurement", "two layouts"])(
  "cancels a pending comment reflow on %s", async change => {
    const { TimelineList } = await import("@/components/issue/timeline-list");
    const entries = comments.map(entry => ({
      ...entry, type: "comment" as const, actor_type: "member", actor_id: "owner",
      resolved_at: entry.id === "c4" ? "2026-01-10" : null,
    }));
    const draw = (rows: typeof entries) => render(createElement(TimelineList, {
      issue, entries: rows, timelineLoading: false, refreshing: false, onRefresh: vi.fn(),
    }));
    await draw(entries);
    const resize = (width: number) => list.onLayout({ nativeEvent: { layout: { width, y: 0, height: 160 } } });
    resize(360);
    list.onContentSizeChange(328, 2000);
    scrollAt(160, 1840);
    if (change === "two layouts") resize(300);
    resize(250);
    if (change === "two layouts") {
      list.onContentSizeChange(268, 2020);
      expect(scrollToEnd).toHaveBeenCalledOnce();
      scrollAt(160, 1860, 2020);
    }
    if (change === "expand after measurement") {
      list.onContentSizeChange(218, 2120);
      expect(scrollToEnd).toHaveBeenCalledOnce();
      scrollAt(160, 1960, 2120);
    }
    scrollToEnd.mockClear();
    if (change === "prepend") {
      await draw([{ ...entries[0], id: "earlier" }, ...entries]);
    } else {
      await act(async () => document.getElementById("resolved.a11y_folded")!.click());
      expect(document.getElementById("resolved.collapse_a11y")).toBeTruthy();
    }
    list.onContentSizeChange(218, 2320);
    list.onContentSizeChange(218, 2420);
    expect(scrollToEnd).not.toHaveBeenCalled();
  },
);

it("reviews a follow-up before sending, retries the same prompt and clears it on a new turn", async () => {
  const { ChatMessageList } = await import("@/components/chat/chat-message-list");
  const send = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
  const action = { label: "Export", prompt: "Export the current orders" };
  const draw = (id: string) => render(createElement(ChatMessageList, {
    messages: [{ id, content: "Ready", chat_session_id: "chat", role: "assistant", task_id: null,
      created_at: "2026-01-01", quick_actions: [action] }],
    loading: false, hasSessions: true, agent: null, onPickPrompt: vi.fn(), onQuickAction: send,
  }));
  const press = async (text: string) => act(async () => {
    const label = Array.from(document.querySelectorAll("span")).find(node => node.textContent === text);
    label!.parentElement!.click();
  });
  await draw("one");
  await press(action.label);
  expect(document.body.textContent).toContain(action.prompt);
  expect(send).not.toHaveBeenCalled();
  await press("composer.send");
  await press("common:actions.retry");
  expect(send.mock.calls).toEqual([[action], [action]]);
  await press(action.label);
  await draw("two");
  expect(document.body.textContent).not.toContain(action.prompt);
});

it("keeps suggestions across compaction but stops at a lead change or another turn", async () => {
  const { ChatMessageList } = await import("@/components/chat/chat-message-list");
  const send = vi.fn();
  const message = { id: "a", content: "Ready", chat_session_id: "chat", role: "assistant" as const, task_id: null,
    created_at: "2026-01-01", quick_actions: [{ label: "Export", prompt: "Export" }] };
  const notice = { ...message, id: "compact", message_kind: "project_notice" as const,
    content: "Earlier context organized", quick_actions: [] };
  const props = { loading: false, hasSessions: true, agent: null, onPickPrompt: vi.fn(), onQuickAction: send };
  await render(createElement(ChatMessageList, { ...props, messages: [message] }));
  expect(document.body.textContent).toContain("Export");
  await render(createElement(ChatMessageList, { ...props, messages: [message, notice] }));
  expect(document.body.textContent).toContain(notice.content);
  expect(document.body.textContent).toContain("Export");
  const leadChange = { ...notice, id: "lead", content: "Lead agent changed" };
  const next = { ...message, id: "next", role: "user" as const, content: "Continue", quick_actions: [] };
  for (const boundary of [leadChange, next]) {
    await render(createElement(ChatMessageList, { ...props, messages: [message, boundary, notice] }));
    expect(document.body.textContent).not.toContain("Export");
  }
  expect(send).not.toHaveBeenCalled();
});
