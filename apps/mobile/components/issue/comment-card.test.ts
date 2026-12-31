// @vitest-environment node
import { Children, isValidElement, type ReactElement } from "react";
import type { TimelineEntry } from "@multica/core/types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/data/api";
import { invalidateSessionEpoch } from "@/data/session-epoch";
import CommentSelectTextRoute from "@/app/(app)/[workspace]/issue/[id]/comment/[commentId]/select-text";
import { QuestionCard } from "./question-card";
import { CommentCard } from "./comment-card";

const selection = vi.hoisted(() => ({
  selectingId: null as string | null,
  setSelecting: vi.fn(),
  platform: { OS: "android" },
  show: vi.fn(),
  alert: vi.fn(),
  remove: vi.fn(),
  deleting: false,
  online: true,
  focused: true,
  workspace: "workspace",
  role: "member",
  cards: {} as Record<string, { checking: string }>,
  keepReplies: true as boolean | undefined,
  push: vi.fn(),
  copy: vi.fn(),
  params: { id: "issue", commentId: "nested" },
  timeline: { data: [] } as { data?: TimelineEntry[]; isPending?: boolean; isError?: boolean },
}));
type CardProps = React.ComponentProps<typeof CommentCard>;
const memo = vi.hoisted(() => ({ compare: undefined as ((a: CardProps, b: CardProps) => boolean) | undefined }));
vi.mock("@shopify/flash-list", () => ({ useRecyclingState: (initial: unknown) => [initial, vi.fn()] }));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  memo: (component: unknown, compare: typeof memo.compare) => {
    if (compare) memo.compare = compare;
    return component;
  },
  useState: (initial: unknown) => [initial, vi.fn()],
  useEffect: vi.fn(),
  useLayoutEffect: (effect: () => void) => effect(),
  useRef: (current: unknown) => ({ current }),
  useCallback: (callback: unknown) => callback,
  useMemo: (create: () => unknown) => create(),
}));
vi.mock("react-native", () => ({
  Platform: selection.platform,
  Alert: { alert: selection.alert },
  Pressable: "Pressable",
  View: "View",
  ScrollView: "ScrollView",
  ActivityIndicator: "ActivityIndicator",
}));
vi.mock("expo-router", () => ({ useNavigation: () => ({ isFocused: () => selection.focused }), router: { push: selection.push }, useLocalSearchParams: () => selection.params }));
vi.mock("expo-clipboard", () => ({ setStringAsync: selection.copy }));
vi.mock("expo-haptics", () => ({
  selectionAsync: async () => {}, notificationAsync: async () => {}, NotificationFeedbackType: { Success: 1 },
}));
vi.mock("@/lib/use-action-sheet", () => ({ useActionSheet: () => ({ showActionSheetWithOptions: selection.show }) }));
vi.mock("@/lib/issue-web-url", () => ({ issueWebUrl: vi.fn() }));
vi.mock("@/data/api", () => ({
  ApiError: class extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));
vi.mock("@/data/queries/billing", () => ({ appConfigOptions: () => ({ queryKey: ["config"] }) }));
vi.mock("@/data/queries/members", () => ({ memberListOptions: () => ({ queryKey: ["members"] }) }));
vi.mock("react-native-reanimated", () => ({ default: { View: "AnimatedView" } }));
vi.mock("@expo/vector-icons", () => ({ Ionicons: "Ionicons" }));
vi.mock("@tanstack/react-query", () => ({
  onlineManager: { isOnline: () => selection.online },
  useQuery: (options: { timeline?: boolean; queryKey?: string[] }) => {
    if (options.timeline) return selection.timeline;
    return options.queryKey?.[0] === "config" ? { data: selection.keepReplies } : {};
  },
  useQueryClient: () => ({
    getQueryData: ([key]: string[]) => {
      if (key === "members") return [{ user_id: "user", role: selection.role }];
      if (key === "config") return { comment_delete_keep_replies_supported: selection.keepReplies };
      return selection.timeline.data;
    },
  }),
}));
vi.mock("@/components/ui/text", () => ({ Text: "Text" }));
vi.mock("@/components/ui/actor-avatar", () => ({ ActorAvatar: "ActorAvatar", useSharedActors: () => ({ getName: () => "Author" }) }));
vi.mock("@/lib/markdown", () => ({ Markdown: "Markdown" }));
vi.mock("@/components/issue/comment-attachment-list", () => ({ CommentAttachmentList: "CommentAttachmentList" }));
vi.mock("@/data/mutations/issues", () => ({
  commentDeleteKeepsReplies: (config: { comment_delete_keep_replies_supported: boolean }) =>
    config.comment_delete_keep_replies_supported === true,
  useDeleteComment: () => ({ mutateAsync: selection.remove, isDeleting: () => selection.deleting }),
  useResolveComment: () => ({}),
  discardFailedComment: vi.fn(),
  useCreateComment: () => ({}),
  useToggleCommentReaction: () => ({}),
}));
vi.mock("@/data/stores/question-drafts-store", () => ({
  questionScope: (_ws: string, _issue: string, id: string) => id,
  useQuestionDrafts: (select: (state: typeof selection) => unknown) => select(selection),
}));
vi.mock("@/data/auth-store", () => ({ useAuthStore: (select: (value: unknown) => unknown) => select({ user: { id: "user" } }) }));
vi.mock("@/data/workspace-store", () => ({
  useWorkspaceStore: Object.assign(
    (select: (value: unknown) => unknown) => select({ currentWorkspaceId: selection.workspace, currentWorkspaceSlug: "demo" }),
    { getState: () => ({ currentWorkspaceId: selection.workspace }) },
  ),
}));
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
  onPress?: () => void;
  accessibilityLabel?: string;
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

function renderBody(id: string, parent = root) {
  const card = CommentCard({ entry: parent, replies, issueId: "issue", issueIdentifier: undefined }) as Element;
  const body = find(card, (node) => node.props.entry?.id === id)!;
  return (body.type as (props: unknown) => Element)(body.props);
}

it("hides only the provisional answer's Markdown until the question is confirmed", () => {
  const provisional = { ...replies[1], question_answer: { question_comment_id: "reply", answers: [], note: "Check" } };
  const props = { entry: root, replies: [replies[0], provisional], issueId: "issue", issueIdentifier: undefined };
  selection.cards = { reply: { checking: "verifying" } };
  const pending = CommentCard(props) as Element;
  selection.cards = {};
  expect(find(pending, node => node.props.entry === replies[0])).toBeDefined();
  expect(find(pending, node => node.props.entry === provisional)).toBeUndefined();
  expect(find(CommentCard(props) as Element, node => node.props.entry === provisional)).toBeDefined();
});

it("opens the original question from the timeline and renders only its prose above the card", () => {
  const body = renderBody(root.id, { ...root, actor_type: "agent", question: {
    text: "Export settings", questions: [{ id: "scope", type: "single", title: "Which orders?", allow_other: true,
      options: [{ id: "all", label: "All" }, { id: "some", label: "Current" }] }],
  } });
  expect(find(body, node => node.type === "Markdown")?.props.content).toBe("Export settings");
  const card = find(body, node => node.type === QuestionCard)!;
  if (!isValidElement<React.ComponentProps<typeof QuestionCard>>(card)) throw new Error("Missing question card");
  QuestionCard(card.props).props.onPress();
  expect(selection.push).toHaveBeenCalledWith({
    pathname: "/[workspace]/issue/[id]/comment/[commentId]/question",
    params: { workspace: "demo", id: "issue", commentId: "root" },
  });
});

it("skips untouched threads on append and refreshes changed replies, selections and attachments", () => {
  const props = { entry: root, replies, issueId: "issue", issueIdentifier: undefined };
  expect(memo.compare!(props, { ...props, replies: [...replies] })).toBe(true);
  expect(memo.compare!(props, { ...props, replies: [replies[0]!, { ...replies[1]!, content: "edited" }] })).toBe(false);
  expect(memo.compare!(props, { ...props, highlightedCommentId: "nested" })).toBe(false);
  expect(memo.compare!(props, { ...props, attachments: [] })).toBe(false);
  expect(memo.compare!(props, { ...props, issueId: "other" })).toBe(false);
});

it("only mounts an animated overlay for the targeted reply", () => {
  const props = { entry: root, replies, issueId: "issue", issueIdentifier: undefined };
  const overlay = (node: Element) => typeof node.type === "function" && node.type.name.endsWith("HighlightOverlay");
  expect(find(CommentCard(props) as Element, overlay)).toBeUndefined();
  const highlighted = CommentCard({ ...props, highlightedCommentId: "nested" }) as Element;
  const type = find(highlighted, overlay)?.type;
  expect(typeof type === "function" && type.name).toBe("ReplyHighlightOverlay");
});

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

describe("Android comment deletion", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(selection, {
      role: "member", focused: true, online: true, workspace: "workspace", deleting: false,
      keepReplies: true, timeline: { data: [root, ...replies] }, selectingId: null,
    });
    selection.platform.OS = "android";
  });

  function openMenu(entry: TimelineEntry) {
    const body = renderBody(entry.id, entry.parent_id ? root : entry);
    const more = find(body, (node) => node.props.accessibilityLabel === "comments.actions")!;
    more.props.onPress!();
    const [menu, choose] = selection.show.mock.calls.at(-1)!;
    return { menu, choose };
  }

  function prompt(entry: TimelineEntry) {
    const { menu, choose } = openMenu(entry);
    expect(menu.options[menu.destructiveButtonIndex]).toBe("common:actions.delete");
    choose(menu.destructiveButtonIndex);
    const [title, preview, buttons] = selection.alert.mock.calls[0]!;
    expect(title).toBe("comments.delete_title");
    expect(buttons[0].style).toBe("cancel");
    expect(buttons[1].style).toBe("destructive");
    return { preview, cancel: buttons[0].onPress, confirm: buttons[1].onPress };
  }

  it.each([root, ...replies])("confirms the selected $id even after rendering a different row", async (entry) => {
    const { preview, confirm } = prompt(entry);
    expect(preview).toContain("Author");
    expect(preview).toContain(content.slice(0, 30));
    expect(preview).toContain("comments.delete_keep_replies");
    expect(preview.length).toBeLessThan(300);
    expect(selection.remove).not.toHaveBeenCalled();
    renderBody(entry.id === "root" ? "nested" : "root");
    await confirm();
    expect(selection.remove).toHaveBeenCalledExactlyOnceWith({
      wsId: "workspace", issueId: "issue", commentId: entry.id, keepReplies: true,
    });
    selection.deleting = true;
    await confirm();
    expect(openMenu(entry).menu.options).not.toContain("common:actions.delete");
    expect(selection.remove).toHaveBeenCalledTimes(1);
  });

  it("shows the attachment name and legacy warning, and cancel sends nothing", () => {
    selection.keepReplies = false;
    const attachment = { filename: "diagram.png" } as NonNullable<TimelineEntry["attachments"]>[number];
    const { preview, cancel } = prompt({ ...root, content: "", attachments: [attachment] });
    expect(preview).toContain("diagram.png");
    expect(preview).toContain("comments.delete_with_replies");
    cancel?.();
    expect(selection.remove).not.toHaveBeenCalled();
  });

  it.each([
    ["guest", "member", "user", true], ["guest", "member", "other", false],
    ["member", "agent", "user", false], ["member", "member", "other", false],
    ["admin", "agent", "agent", true], ["owner", "member", "other", true],
  ] as const)("checks %s permissions on %s comments by %s", (role, actor_type, actor_id, allowed) => {
    selection.role = role;
    const { menu } = openMenu({ ...root, actor_type, actor_id });
    expect(menu.options.includes("common:actions.delete")).toBe(allowed);
    expect(menu.options).toContain("comments.reply");
  });

  it("hides delete for unsent, in-flight and unconfigured rows even for an admin", () => {
    selection.role = "admin";
    const optimistic = renderBody("optimistic-1", { ...root, id: "optimistic-1" });
    optimistic.props.onLongPress!();
    expect(selection.show.mock.calls[0]![0].options).not.toContain("common:actions.delete");
    expect(openMenu({ ...root, supplement_task_id: "run", supplement_status: "pending" }).menu.options)
      .not.toContain("common:actions.delete");
    expect(openMenu({ ...root, supplements: [{ task_id: "run", status: "delivering" }] }).menu.options)
      .not.toContain("common:actions.delete");
    selection.keepReplies = undefined;
    expect(openMenu(root).menu.options).not.toContain("common:actions.delete");
  });

  it.each([
    ["workspace", () => { selection.workspace = "other"; }],
    ["navigation", () => { selection.focused = false; }],
    ["session", invalidateSessionEpoch],
    ["offline", () => { selection.online = false; }],
    ["capability", () => { selection.keepReplies = false; }],
    ["removed", () => { selection.timeline.data = []; }],
    ["edited", () => { selection.timeline.data = [{ ...root, content: "changed" }]; }],
  ] as const)("rejects a stale confirmation after a change to %s", async (_, change) => {
    const { confirm } = prompt(root);
    change();
    await confirm();
    expect(selection.remove).not.toHaveBeenCalled();
    expect(selection.alert).toHaveBeenLastCalledWith("comments.delete_failed_title", expect.any(String));
  });

  it.each([[403, "denied"], [404, "missing"], [409, "delivering"], [500, "failed"], [0, "failed"]] as const)(
    "shows recovery feedback for status %s", async (status, key) => {
      selection.remove.mockRejectedValueOnce(status ? new ApiError("failure", status) : new Error("network"));
      await prompt(root).confirm();
      expect(selection.alert).toHaveBeenLastCalledWith("comments.delete_failed_title", `comments.delete_${key}`);
    },
  );

  it("renders only the root placeholder and surviving reply in a deleted chain", () => {
    const deleted_at = "2026-11-02T01:00:00Z";
    const deleted = { ...root, deleted_at };
    const body = renderBody(root.id, deleted);
    expect(body.props.children).toBe("comments.deleted");
    expect(body.props.onLongPress).toBeUndefined();
    const card = CommentCard({ entry: deleted, replies: [{ ...replies[0]!, deleted_at }, replies[1]!],
      issueId: "issue", issueIdentifier: undefined }) as Element;
    expect(find(card, (node) => node.props.entry?.id === "reply")).toBeUndefined();
    expect(find(card, (node) => node.props.entry?.id === "nested")).toBeDefined();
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
