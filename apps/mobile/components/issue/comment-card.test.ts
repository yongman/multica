// @vitest-environment node
import { Children, isValidElement, type ReactElement } from "react";
import type { TimelineEntry } from "@multica/core/types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import CommentSelectTextRoute from "@/app/(app)/[workspace]/issue/[id]/comment/[commentId]/select-text";
import { CommentCard } from "./comment-card";

const selection = vi.hoisted(() => ({
  selectingId: null as string | null,
  setSelecting: vi.fn(),
  platform: { OS: "android" },
  show: vi.fn(),
  push: vi.fn(),
  copy: vi.fn(),
  params: { id: "issue", commentId: "nested" },
  timeline: { data: [] } as { data?: TimelineEntry[]; isPending?: boolean; isError?: boolean },
}));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: (initial: unknown) => [initial, vi.fn()],
  useEffect: vi.fn(),
  useCallback: (callback: unknown) => callback,
  useMemo: (create: () => unknown) => create(),
}));
vi.mock("react-native", () => ({
  Platform: selection.platform,
  Pressable: "Pressable",
  View: "View",
  ScrollView: "ScrollView",
  ActivityIndicator: "ActivityIndicator",
}));
vi.mock("expo-router", () => ({ router: { push: selection.push }, useLocalSearchParams: () => selection.params }));
vi.mock("expo-clipboard", () => ({ setStringAsync: selection.copy }));
vi.mock("expo-haptics", () => ({
  selectionAsync: async () => {}, notificationAsync: async () => {}, NotificationFeedbackType: { Success: 1 },
}));
vi.mock("@/lib/use-action-sheet", () => ({ useActionSheet: () => ({ showActionSheetWithOptions: selection.show }) }));
vi.mock("@/lib/issue-web-url", () => ({ issueWebUrl: vi.fn() }));
vi.mock("@/data/queries/billing", () => ({ appConfigOptions: () => ({}) }));
vi.mock("react-native-reanimated", () => ({ default: { View: "AnimatedView" } }));
vi.mock("@expo/vector-icons", () => ({ Ionicons: "Ionicons" }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: (options: { timeline?: boolean }) => options.timeline ? selection.timeline : {},
  useQueryClient: () => ({}),
}));
vi.mock("@/components/ui/text", () => ({ Text: "Text" }));
vi.mock("@/components/ui/actor-avatar", () => ({ ActorAvatar: "ActorAvatar" }));
vi.mock("@/data/use-actor-name", () => ({ useActorLookup: () => ({ getName: () => "Author" }) }));
vi.mock("@/lib/markdown", () => ({ Markdown: "Markdown" }));
vi.mock("@/components/issue/comment-attachment-list", () => ({ CommentAttachmentList: "CommentAttachmentList" }));
vi.mock("@/data/mutations/issues", () => ({
  commentDeleteKeepsReplies: vi.fn(),
  useDeleteComment: () => ({}),
  useResolveComment: () => ({}),
  discardFailedComment: vi.fn(),
  useCreateComment: () => ({}),
  useToggleCommentReaction: () => ({}),
}));
vi.mock("@/data/auth-store", () => ({ useAuthStore: (select: (value: unknown) => unknown) => select({ user: { id: "user" } }) }));
vi.mock("@/data/workspace-store", () => ({ useWorkspaceStore: (select: (value: unknown) => unknown) => select({ currentWorkspaceId: "workspace", currentWorkspaceSlug: "demo" }) }));
vi.mock("@/data/queries/issues", () => ({
  issueAttachmentsOptions: () => ({}),
  issueTimelineOptions: () => ({ timeline: true }),
}));
vi.mock("@/data/stores/failed-comments-store", () => ({ useFailedCommentsStore: (select: (value: unknown) => unknown) => select({ failed: {} }) }));
vi.mock("@/lib/use-color-scheme", () => ({ useColorScheme: () => ({ colorScheme: "light" }) }));
vi.mock("@/lib/theme", () => ({ THEME: { light: {} } }));
vi.mock("@/lib/time-ago", () => ({ timeAgo: () => "just now" }));
vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (key: string) => key }) }));
vi.mock("./reaction-bar", () => ({ ReactionBar: "ReactionBar" }));
vi.mock("@/data/comment-select-store", () => ({
  useCommentSelectStore: Object.assign(
    (select: (value: unknown) => unknown) => select(selection),
    { getState: () => selection },
  ),
}));

type Element = ReactElement<{
  children?: React.ReactNode;
  className?: string;
  entry?: TimelineEntry;
  content?: string;
  selectable?: boolean;
  onLongPress?: () => void;
}>;

function find(element: Element, predicate: (node: Element) => boolean): Element | undefined {
  if (predicate(element)) return element;
  for (const child of Children.toArray(element.props.children)) {
    if (!isValidElement(child)) continue;
    const found = find(child as Element, predicate);
    if (found) return found;
  }
}

const content = "https://example.com/" + "0123456789abcdef".repeat(50);
const root: TimelineEntry = {
  id: "root", type: "comment", content, created_at: "2026-11-01T00:00:00Z",
  actor_type: "member", actor_id: "user", actor_name: "Author".repeat(50),
};
const replies = [
  { ...root, id: "reply", parent_id: "root" },
  { ...root, id: "nested", parent_id: "reply" },
];

function renderBody(id: string) {
  const card = CommentCard({ entry: root, replies, issueId: "issue", issueIdentifier: undefined }) as Element;
  const body = find(card, (node) => node.props.entry?.id === id)!;
  return (body.type as (props: unknown) => Element)(body.props);
}

describe("comment long-press actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selection.platform.OS = "android";
  });

  function choose(entry: TimelineEntry, label: string) {
    renderBody(entry.id).props.onLongPress!();
    const [{ options }, onSelect] = selection.show.mock.calls[0]!;
    expect(options).toContain(label);
    onSelect(options.indexOf(label));
  }

  it.each([root, ...replies])("opens Android text selection outside the timeline for $id", (entry) => {
    choose(entry, "comments.select_text");
    expect(selection.push).toHaveBeenCalledWith({
      pathname: "/[workspace]/issue/[id]/comment/[commentId]/select-text",
      params: { workspace: "demo", id: "issue", commentId: entry.id },
    });
    expect(selection.setSelecting).not.toHaveBeenCalled();
    expect(selection.copy).not.toHaveBeenCalled();
  });

  it("keeps inline selection on iOS", () => {
    selection.platform.OS = "ios";
    choose(root, "comments.select_text");
    expect(selection.setSelecting).toHaveBeenCalledWith(root.id);
    expect(selection.push).not.toHaveBeenCalled();
  });

  it("copies the entire comment directly with Copy", () => {
    choose(root, "comments.copy");
    expect(selection.copy).toHaveBeenCalledWith(content);
    expect(selection.push).not.toHaveBeenCalled();
  });

  it("keeps a nested reply's source together in a single scrollable native selection", () => {
    const source = "选取 **部分文字**\n\n```ts\nconst value = 1;\n```\n" + content;
    selection.timeline = { data: [root, replies[0]!, { ...replies[1]!, content: source }] };
    const screen = CommentSelectTextRoute() as Element;
    const scroll = find(screen, (node) => node.type === "ScrollView")!;
    const text = find(scroll, (node) => node.type === "Text" && !!node.props.selectable)!;
    expect(text.props.children).toBe(source);
    expect(find(screen, (node) => node.type === "Pressable")).toBeUndefined();
  });

  it("waits for the timeline before reporting a missing comment", () => {
    selection.timeline = { isPending: true };
    const screen = CommentSelectTextRoute() as Element;
    expect(find(screen, (node) => node.type === "ActivityIndicator")).toBeDefined();
    expect(find(screen, (node) => node.props.children === "comments.deleted")).toBeUndefined();
  });

  it.each([
    { state: "failed", result: { isError: true }, message: "common:states.error" },
    { state: "removed", result: { data: [root] }, message: "comments.deleted" },
    {
      state: "deleted",
      result: { data: [root, { ...replies[1]!, deleted_at: "2026-11-02T00:00:00Z" }] },
      message: "comments.deleted",
    },
  ])("shows the correct message without selectable text for a $state reply", ({ result, message }) => {
    selection.timeline = result;
    const screen = CommentSelectTextRoute() as Element;
    expect(find(screen, (node) => !!node.props.selectable)).toBeUndefined();
    expect(find(screen, (node) => node.props.children === message)).toBeDefined();
  });
});

describe("comment body width wiring", () => {
  it.each(["root", "reply", "nested"])("bounds %s in normal and selection modes", (id) => {
    for (const selectingId of [null, id]) {
      selection.selectingId = selectingId;
      const body = renderBody(id);
      expect(body.props.className).toContain("max-w-full");
      const markdown = find(body, (node) => node.type === "Markdown")!;
      expect(markdown.props.content).toBe(content);
      expect(markdown.props.selectable).toBe(selectingId === id);
      expect(body.type).toBe(selectingId === id ? "View" : "Pressable");
      selection.selectingId = null;
    }
  });
});
