// @vitest-environment node
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import type { ChatMessage } from "@multica/core/types";
import { beforeEach, expect, it, vi } from "vitest";
import { ChatMessageList } from "./chat-message-list";

// Keep the list's state across renders, including the empty and loading views.
const state = vi.hoisted(() => ({ selection: null as string | null }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useLayoutEffect: vi.fn(),
  useRef: (current: unknown) => ({ current }),
  useCallback: (callback: unknown) => callback,
  useMemo: (create: () => unknown) => create(),
  useState: () => [state.selection, (text: string | null) => { state.selection = text; }],
}));
vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator", Pressable: "Pressable", View: "View", Platform: { OS: "android" },
}));
vi.mock("@shopify/flash-list", () => ({ FlashList: "FlashList" }));
vi.mock("@expo/vector-icons", () => ({}));
vi.mock("@/data/chat-select-store", () => ({ useChatSelectStore: () => null }));
vi.mock("@/data/queries/chat", () => ({}));
vi.mock("@/lib/use-color-scheme", () => ({}));
vi.mock("@/lib/theme", () => ({}));
vi.mock("@/lib/i18n", () => ({}));
vi.mock("@/lib/markdown", () => ({}));
vi.mock("@/lib/markdown/image-sequence", () => ({ ImageSequenceProvider: "ImageSequenceProvider" }));
vi.mock("@/components/ui/text", () => ({}));
vi.mock("@/components/ui/collapsible", () => ({}));
vi.mock("@/components/issue/comment-attachment-list", () => ({}));
vi.mock("./message-long-press", () => ({}));
vi.mock("./chat-timeline", () => ({}));
vi.mock("./status-pill", () => ({}));
vi.mock("./chat-empty-state", () => ({ ChatEmptyState: "ChatEmptyState" }));
vi.mock("./chat-text-selection", () => ({ ChatTextSelection: "ChatTextSelection" }));

const pending: ChatMessage = {
  id: "optimistic-1", chat_session_id: "session", role: "user", content: "first",
  task_id: null, created_at: "2026-01-01T00:00:00Z",
};

function find(node: ReactNode, type: string): ReactElement | undefined {
  if (!isValidElement<{ children?: ReactNode }>(node)) return;
  if (node.type === type) return node;
  for (const child of Children.toArray(node.props.children)) {
    const match = find(child, type);
    if (match) return match;
  }
}

function renderList(messages: ChatMessage[], loading = false) {
  return ChatMessageList({ messages, loading, hasSessions: true, agent: null, onPickPrompt: vi.fn() });
}

beforeEach(() => {
  state.selection = null;
  const list = find(renderList([pending]), "FlashList")!;
  const { renderItem } = list.props as {
    renderItem: (args: { item: ChatMessage }) => ReactElement<{ onSelectText: (text: string) => void }>;
  };
  renderItem({ item: pending }).props.onSelectText(pending.content);
  expect(find(renderList([pending]), "ChatTextSelection")?.props).toMatchObject({ content: "first" });
});

it.each([false, true])("discards the failed first send's selection before retry (loading=%s)", (loading) => {
  expect(find(renderList([], loading), "ChatTextSelection")).toBeUndefined();
  const retry = { ...pending, id: "optimistic-2", content: "edited retry" };
  expect(find(renderList([retry]), "ChatTextSelection")).toBeUndefined();
});

it("keeps the selection through server ID replacement and a new reply", () => {
  const saved = { ...pending, id: "saved" };
  const reply: ChatMessage = { ...saved, id: "reply", role: "assistant", content: "answer" };
  for (const messages of [[saved], [saved, reply]]) {
    expect(find(renderList(messages), "ChatTextSelection")?.props).toMatchObject({ content: "first" });
  }
});
