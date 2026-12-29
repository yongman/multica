// @vitest-environment happy-dom
// Mount the routes, picker, composer and pinned keyboard controller. The native
// window, worklet scheduler and Yoga measurements are simulated in this suite.
import { act, createElement, useEffect, useRef, type ReactNode, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { host } from "./direct-chat-test-host";
import { AgentSchema, EMPTY_ISSUE_FALLBACK } from "./schemas";
import { useWorkspaceStore } from "./workspace-store";
import { useChatDraftsStore } from "./stores/chat-drafts-store";
import { useMentionDraftStore } from "./stores/mention-draft-store";

const issue = { ...EMPTY_ISSUE_FALLBACK, workspace_id: "test", id: host.issueId, identifier: "EX-1" };
const agents = ["one", "two"].map(id => AgentSchema.parse({ id, name: id, runtime_id: "r", owner_id: "owner" }));
const frame = { height: 568, top: 88, safe: 24, origin: 0 };
let availability = "online";
type Layout = (event: { nativeEvent: { layout: { y: number; height: number } } }) => void;
type Event = { height: number; progress: number };
type Handler = { onStart(event: Event): void; onMove(event: Event): void; onEnd(event: Event): void };
const handlers = new Set<Handler>();
let measureKeyboardView: Layout;
let measureContent: Layout | undefined;
let animatedPadding: () => { paddingBottom: number };
// The Android controller uses getLocationOnScreen, including the split's origin.
const position = vi.fn(async () => ({ x: 0, y: frame.origin + frame.top }));
const navigate = vi.fn();
const menu = vi.fn();

vi.doUnmock("@/components/ui/keyboard-avoiding-view");
vi.doUnmock("@/components/chat/agent-picker-sheet");
vi.doUnmock("@/components/chat/offline-banner");
vi.doMock("@/lib/use-agent-presence", () => ({ useAgentPresence: () => ({ availability }) }));
vi.doMock("expo-router/react-navigation", () => ({ useHeaderHeight: () => frame.top }));
vi.doUnmock("@/components/issue/composer-attachment-row");
vi.doMock("nativewind", () => ({ cssInterop: vi.fn() }));
vi.doMock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: frame.safe }) }));
vi.doMock("react-native-keyboard-controller/src/bindings", () => ({ KeyboardControllerNative: { viewPositionInWindow: position } }));
vi.doMock("react-native-keyboard-controller/src/context", () => ({
  useKeyboardContext: () => ({ reanimated: { height: { value: 0 }, progress: { value: 0 } } }),
}));
vi.doMock("react-native-keyboard-controller/src/hooks", () => ({
  useWindowDimensions: () => frame,
  useKeyboardHandler: (handler: Handler) => useEffect(() => {
    handlers.add(handler);
    return () => { handlers.delete(handler); };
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
      return createElement("div", { ref, id: "keyboard" }, children);
    },
  },
}));
vi.doMock("react-native-keyboard-controller", async () => {
  const controller = await vi.importActual<{ default: unknown }>("react-native-keyboard-controller/src/components/KeyboardAvoidingView/index.tsx");
  return { KeyboardAvoidingView: controller.default, KeyboardStickyView: () => { throw Error("Duplicate keyboard handler"); } };
});
vi.doMock("react-native", () => ({
  Platform: { OS: "android" },
  View: ({ children, style, className, onLayout }: Box) => {
    if (onLayout) measureContent = onLayout;
    const flatStyle = Array.isArray(style) ? Object.assign({}, ...style) : style;
    return createElement("div", { className, style: flatStyle }, children);
  },
  Modal: ({ visible, children }: Box & { visible: boolean }) => visible ? createElement("section", null, children) : null,
  ScrollView: ({ children, horizontal, style }: Box & { horizontal: boolean }) =>
    createElement("div", { id: horizontal ? "chips" : "scroll", style }, children),
  Pressable: ({ children, onPress, accessibilityLabel, style }: Box & { onPress: () => void; accessibilityLabel?: string }) =>
    createElement("div", { onClick: onPress, id: accessibilityLabel, style }, children),
  TextInput: ({ style, value, multiline, onChangeText }: {
    style: { flexShrink: number; minHeight: number; maxHeight: number };
    value: string;
    multiline: boolean;
    onChangeText(text: string): void;
  }) => {
    host.typeText.mockImplementation(onChangeText);
    return createElement(multiline ? "textarea" : "input", {
      style: { minHeight: style.minHeight, maxHeight: style.maxHeight },
      value, readOnly: true, "data-shrink": style.flexShrink,
    });
  },
  Keyboard: { dismiss: vi.fn() }, Alert: { alert: vi.fn() }, ActivityIndicator: () => null,
}));
vi.doMock("expo-router", () => ({
  router: { navigate }, useNavigation: () => ({ isFocused: () => true }),
  Stack: { Screen: ({ options }: { options: { headerRight?: () => ReactNode } }) => options.headerRight?.() },
  useFocusEffect: vi.fn(), useIsFocused: () => true,
  useLocalSearchParams: () => navigate.mock.lastCall?.[0].params ?? { workspace: "test", id: issue.id },
}));
vi.doMock("@tanstack/react-query", async () => ({
  ...await vi.importActual<typeof import("@tanstack/react-query")>("@tanstack/react-query"),
  useInfiniteQuery: () => ({ data: { pages: [] } }),
  useQuery: ({ queryKey }: { queryKey: string[] }) => {
    if (queryKey[0] === "agents") return { data: agents };
    if (queryKey[0] === "members") return { data: [{ user_id: "owner", role: "member" }] };
    if (queryKey[0] === "issues") return { data: issue };
    if (queryKey[1] === "messages" && queryKey[2] === "side") {
      return { data: [{ id: "msg", chat_session_id: "side", role: "user", content: "hello" }] };
    }
    if (queryKey[1] === "pending-task") return { data: {} };
    return {};
  },
}));
vi.mock("@/data/api", () => ({
  ApiError: class extends Error {},
  api: {
    markChatSessionRead: async () => {},
    createChatSession: async () => ({ id: "side", workspace_id: "test", agent_id: "two", creator_id: "owner" }),
    sendChatMessage: async () => ({ message_id: "msg", task_id: "task", attachment_ids: ["file"] }),
  },
}));
vi.mock("@/data/realtime/use-chat-session-realtime", () => ({ useChatSessionRealtime: vi.fn() }));
vi.mock("@/components/ui/actor-avatar", () => ({ ActorAvatar: () => null, ActorAvatarProvider: ({ children }: Box) => children }));
vi.mock("expo-clipboard", () => ({}));
vi.mock("@/lib/use-action-sheet", () => ({ useActionSheet: () => ({ showActionSheetWithOptions: menu }) }));
vi.mock("@/data/realtime/use-issue-realtime", () => ({ useIssueRealtime: vi.fn() }));
vi.mock("@/data/mutations/issues", () => ({ useDeleteIssue: vi.fn() }));
vi.mock("@/data/mutations/pins", () => ({ useCreatePin: vi.fn(), useDeletePin: vi.fn() }));
vi.mock("@/components/issue/agent-header-badge", () => ({ AgentHeaderBadge: () => null }));
vi.mock("@/components/issue/timeline-list", () => ({ TimelineList: () => null }));
vi.mock("@/components/issue/inline-comment-composer", () => ({ InlineCommentComposer: () => null }));
vi.mock("@/data/attachment-media", () => ({}));
vi.mock("@/lib/markdown/lightbox-provider", () => ({ useLightbox: () => ({}) }));
vi.mock("@/lib/markdown", () => ({}));
vi.mock("@/lib/markdown/image-sequence", () => ({ ImageSequenceProvider: ({ children }: Box) => children }));
vi.mock("@/components/ui/collapsible", () => ({}));
vi.mock("@/components/issue/comment-attachment-list", () => ({}));
vi.mock("@/components/chat/message-long-press", () => ({}));
vi.mock("@/components/chat/chat-timeline", () => ({}));
vi.mock("@/components/chat/status-pill", () => ({}));
vi.mock("@/components/chat/chat-text-selection", () => ({}));
vi.mock("@shopify/flash-list", () => ({
  FlashList: ({ ListFooterComponent, data }: { ListFooterComponent?: ReactNode; data: { content: string }[] }) =>
    createElement("div", { id: "history" }, data[0]?.content, ListFooterComponent),
}));

const { default: IssueChat } = await import("@/app/(app)/[workspace]/issue/[id]/chat");
const { default: ChatTab } = await import("@/app/(app)/[workspace]/(tabs)/chat");
const { ProjectConversation } = await import("@/components/project/project-conversation");
const { default: IssueDetail } = await import("@/app/(app)/[workspace]/issue/[id]");
let root: Root;
let client: QueryClient;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  Object.assign(frame, { height: 568, top: 88, safe: 24, origin: 0 });
  availability = "online";
  useWorkspaceStore.setState({ currentWorkspaceId: "test", currentWorkspaceSlug: "test" });
  useChatDraftsStore.setState(useChatDraftsStore.getInitialState());
  useMentionDraftStore.setState(useMentionDraftStore.getInitialState());
  root = createRoot(document.body.appendChild(document.createElement("div")));
  client = new QueryClient();
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
async function render(screen: ReactNode) {
  measureContent = undefined;
  await act(async () => root.render(createElement(QueryClientProvider, { client }, screen)));
}
async function openIssue() {
  await render(createElement(IssueDetail));
  await act(async () => document.getElementById("menu.issue_actions")!.click());
  const [{ options }, select] = menu.mock.lastCall!;
  await act(async () => select(options.indexOf("menu.chat")));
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
async function keyboard(height: number, container: number) {
  const event = { height, progress: height ? 1 : 0 };
  for (const handler of handlers) {
    handler.onStart(event);
    handler.onMove(event);
    handler.onEnd(event);
  }
  const available = container - animatedPadding().paddingBottom;
  await act(async () => measureContent?.({ nativeEvent: { layout: { y: 0, height: available } } }));
  return available;
}

async function composeWithChips() {
  await act(async () => document.getElementById("composer.message")!.click());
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

it.each([[568, 88, 24], [640, 103, 0], [780, 80, 48]])("fits the issue composer in a %i dp window", async (height, top, safe) => {
  Object.assign(frame, { height, top, safe });
  await openIssue();
  const outer = document.getElementById("keyboard")!.parentElement!;
  const container = await measure(parseFloat(outer.style.paddingBottom) || 0);
  expect(position).not.toHaveBeenCalled();
  expect(measureContent).toBeDefined();
  const text = await composeWithChips();
  const editor = document.querySelector("textarea")!;
  const boundaries = [320, 319, 144, 143, 100, 99, 76, 75, 64, 44];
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
    expect(single).toBe(available < 100);
    expect(inline).toBe(available < 144);
    const padding = (box: HTMLElement) => parseFloat(box.style.paddingTop) + parseFloat(box.style.paddingBottom);
    expect(padding(composer)).toBe(available < 320 ? 2 : 12);
    // Minimum extent from the rendered hierarchy. 32dp toolbar buttons,
    // 28dp chips plus 4dp scroll padding and a 1dp border on either side.
    const line = parseFloat(editor.style.minHeight);
    const controls = 32 + padding(toolbar);
    const body = single ? Math.max(line, controls) : line + controls;
    const minimum = padding(composer) + 2 + body + (inline ? 0 : 32 + padding(chips.parentElement!));
    const reserved = parseFloat(history.style.minHeight);
    expect(reserved).toBeGreaterThanOrEqual(Math.min(20, available - 44));
    expect(top + reserved + minimum).toBeLessThanOrEqual(height - Math.max(ime, safe));
  }
  // A parent that already ends at the IME must not pay for it again.
  expect(await keyboard(320, await measure(320))).toBe(height - top - 320);
  await render(createElement(IssueDetail));
  expect(document.getElementById("keyboard")).toBeNull();
  expect(handlers.size).toBe(0);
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
        expect(parseFloat(history.style.minHeight)).toBe(remaining === 100 ? 20 : 32);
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

it("uses the in-page header for Chat and the native offset for project chat", async () => {
  await render(createElement(ChatTab));
  const tab = await measure(0, frame.top);
  expect(await keyboard(320, tab)).toBe(160);
  expect(position).not.toHaveBeenCalled();
  expect(measureContent).toBeUndefined();
  await render(createElement(ProjectConversation, {
    binding: { userId: "owner", role: "member", workspaceId: "test", projectId: "project", agentId: "one", sessionId: "s" },
    agent: agents[0], archived: false, onFailure: vi.fn(), tabs: createElement("div", { id: "tabs" }),
  }));
  const project = await measure(frame.safe);
  expect(position).toHaveBeenCalled();
  expect(await keyboard(320, project)).toBe(160);
  expect(document.getElementById("tabs")).toBeNull();
  expect(await keyboard(0, project)).toBe(456);
  expect(document.getElementById("tabs")).toBeTruthy();
});
