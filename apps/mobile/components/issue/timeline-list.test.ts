// @vitest-environment node
import type { ComponentProps, ReactElement } from "react";
import type { Issue, TimelineEntry } from "@multica/core/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useReplyTargetStore } from "@/data/stores/reply-target-store";
import { TimelineList, type TimelineHandle } from "./timeline-list";

const clearSelection = vi.hoisted(() => vi.fn());
const lastViewed = vi.hoisted(() => vi.fn<() => string | undefined>());
const platform = vi.hoisted(() => ({ OS: "android" }));
// Mobile has no React renderer, so a minimal hook runner drives the real
// component: state, refs, memos and effects with dependency checks, and
// re-renders until state settles.
const runner = vi.hoisted(() => {
  type Slot = { value?: unknown; deps?: readonly unknown[]; cleanup?: (() => void) | void };
  const slots: Slot[] = [];
  let cursor = 0;
  let dirty = false;
  let pending: { slot: Slot; effect: () => (() => void) | void }[] = [];

  const changed = (slot: Slot, deps?: readonly unknown[]) =>
    !deps || !slot.deps || deps.length !== slot.deps.length || deps.some((dep, i) => !Object.is(dep, slot.deps![i]));
  const next = (): Slot => (slots[cursor++] ??= {});

  const hooks = {
    useState<T>(initial: T | (() => T)) {
      const slot = next();
      if (!("value" in slot)) slot.value = typeof initial === "function" ? (initial as () => T)() : initial;
      const set = (update: T | ((prev: T) => T)) => {
        const value = typeof update === "function" ? (update as (prev: T) => T)(slot.value as T) : update;
        if (Object.is(value, slot.value)) return;
        slot.value = value;
        dirty = true;
      };
      return [slot.value as T, set] as const;
    },
    useRef<T>(initial: T) {
      const slot = next();
      if (!("value" in slot)) slot.value = { current: initial };
      return slot.value as { current: T };
    },
    useImperativeHandle<T>(ref: { current: T } | undefined, create: () => T) {
      if (ref) ref.current = create();
    },
    useMemo<T>(create: () => T, deps: readonly unknown[]) {
      const slot = next();
      if (changed(slot, deps)) {
        slot.value = create();
        slot.deps = deps;
      }
      return slot.value as T;
    },
    useCallback<T>(callback: T, deps: readonly unknown[]) {
      return hooks.useMemo(() => callback, deps);
    },
    useEffect(effect: () => (() => void) | void, deps?: readonly unknown[]) {
      const slot = next();
      if (!changed(slot, deps)) return;
      slot.deps = deps;
      pending.push({ slot, effect });
    },
  };

  function render<P>(component: (props: P) => unknown, props: P) {
    let output: unknown;
    for (let pass = 0; pass < 10; pass++) {
      cursor = 0;
      dirty = false;
      output = component(props);
      const effects = pending;
      pending = [];
      for (const { slot, effect } of effects) {
        slot.cleanup?.();
        slot.cleanup = effect();
      }
      if (!dirty) return output;
    }
    throw new Error("render did not settle");
  }

  function reset() {
    for (const slot of slots) slot.cleanup?.();
    slots.length = 0;
    pending = [];
  }

  return { hooks, render, reset };
});

vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  ...runner.hooks,
  useLayoutEffect: runner.hooks.useEffect,
  memo: (component: unknown) => component,
}));
vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator", Pressable: "Pressable", RefreshControl: "RefreshControl", View: "View",
  Platform: platform,
}));
vi.mock("@shopify/flash-list", () => ({
  FlashList: "FlashList",
  useRecyclingState: (initial: () => unknown, deps: unknown[]) => {
    const cell = runner.hooks.useMemo(() => ({ value: initial() }), deps);
    const [, redraw] = runner.hooks.useState(0);
    const set = runner.hooks.useCallback((value: unknown) => {
      cell.value = value;
      redraw((n) => n + 1);
    }, [cell]);
    return [cell.value, set];
  },
}));
vi.mock("@expo/vector-icons", () => ({ Ionicons: "Ionicons" }));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: undefined }) }));
vi.mock("@/components/ui/text", () => ({ Text: "Text" }));
vi.mock("@/components/ui/button", () => ({ Button: "Button" }));
vi.mock("./issue-header-card", () => ({ IssueHeaderCard: "IssueHeaderCard" }));
vi.mock("./issue-description", () => ({ IssueDescription: "IssueDescription" }));
vi.mock("./issue-reaction-row", () => ({ IssueReactionRow: "IssueReactionRow" }));
vi.mock("./issue-children", () => ({ IssueChildren: "IssueChildren" }));
vi.mock("./activity-row", () => ({ ActivityRow: "ActivityRow" }));
vi.mock("./comment-card", () => ({ CommentCard: "CommentCard" }));
vi.mock("@/data/stores/last-viewed-store", () => ({
  useLastViewedStore: Object.assign(
    (select: (state: unknown) => unknown) => select({ markViewed: vi.fn() }),
    { getState: () => ({ getLastViewed: lastViewed }) },
  ),
}));
vi.mock("@/lib/markdown/image-sequence", () => ({ ImageSequenceProvider: "ImageSequenceProvider" }));
vi.mock("@/data/queries/issues", () => ({ issueAttachmentsOptions: () => ({}) }));
vi.mock("@/data/workspace-store", () => ({
  useWorkspaceStore: (select: (state: unknown) => unknown) => select({ currentWorkspaceId: "workspace-1" }),
}));
vi.mock("@/lib/use-color-scheme", () => ({ useColorScheme: () => ({ colorScheme: "light" }) }));
vi.mock("@/lib/theme", () => ({ THEME: { light: {} } }));
vi.mock("@/lib/i18n", () => {
  const t = (key: string) => key;
  return { useT: () => ({ t }) };
});
vi.mock("@/data/comment-select-store", () => ({
  useCommentSelectStore: Object.assign(
    (select: (state: unknown) => unknown) => select({ selectingId: null }),
    { getState: () => ({ clear: clearSelection }) },
  ),
}));

type Element = ReactElement<{ children?: unknown; data?: unknown[]; renderItem?: (info: { item: unknown }) => Element; highlightedCommentId?: string | null }>;

const root: TimelineEntry = {
  type: "comment", id: "root", actor_type: "member", actor_id: "user-1", content: "Earlier comment",
  parent_id: null, created_at: "2026-11-15T17:00:00Z", updated_at: "2026-11-15T17:00:00Z",
};
const notice: TimelineEntry = {
  ...root, id: "failure-notice", actor_type: "agent", actor_id: "agent-1", comment_type: "system",
  source_task_id: "task-1", parent_id: "root", created_at: "2026-11-15T17:01:00Z",
};

function findList(node: unknown): Element | undefined {
  if (!node || typeof node !== "object") return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findList(child);
      if (found) return found;
    }
    return undefined;
  }
  const element = node as Element;
  if (element.type === "FlashList") return element;
  return findList(element.props?.children);
}

function open(entries: TimelineEntry[], nonce = "tap-1") {
  const list = timeline(entries, { highlightCommentId: "task-1", highlightNonce: nonce });
  return {
    rows: list.data.length,
    highlight: list.renderRow("root").props.highlightedCommentId,
  };
}

const threads = Array.from({ length: 7 }, (_, i) => ({
  ...root, id: `thread-${i}`, created_at: `2026-11-15T17:0${i}:00Z`,
}));
const reply = { ...notice, parent_id: threads[2]!.id };

type Item = { entry: TimelineEntry; replies: TimelineEntry[] } | { kind: string; count?: number };

function timeline(entries: TimelineEntry[], options: Partial<ComponentProps<typeof TimelineList>> = {}) {
  const tree = runner.render(TimelineList, {
    issue: { id: "issue-1", identifier: "MUL-1", description: "Details" } as Issue,
    entries, timelineLoading: false, refreshing: false, onRefresh: () => {},
    ...options,
  }) as ReactElement<{ children: ReactElement<{ children: ReactElement<{ count: number; onPress: () => void }>[] }> }>;
  const list = findList(tree)! as ReactElement<{
    ListHeaderComponent: ReactElement<{ children: Element[] }>;
    ref: { current: { scrollToTop: () => void; scrollToEnd: () => void; scrollToIndex: () => void } };
    data: Item[];
    keyExtractor: (item: Item) => string;
    getItemType: (item: Item) => string;
    maintainVisibleContentPosition: object;
    onScrollBeginDrag: () => void;
    onScroll: (event: unknown) => void;
    initialScrollIndex?: number;
    renderItem: (info: { item: Item }) => ReactElement<{
      onPress: () => void;
      highlightedCommentId?: string;
      replies?: TimelineEntry[];
    }>;
  }>;
  const ids = list.props.data.map((item) => "entry" in item ? item.entry.id : item.kind);
  const renderRow = (id: string) => list.props.renderItem({ item: list.props.data[ids.indexOf(id)]! });
  const header = list.props.ListHeaderComponent.props.children.filter(Boolean).map((child) => child.type);
  const chip = tree.props.children.props.children.find((child) => child?.props?.count)?.props;
  return { ...list.props, ids, header, renderRow, chip };
}

describe("TimelineList", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    runner.reset();
    lastViewed.mockReset();
    platform.OS = "android";
    vi.useRealTimers();
  });

  it("preserves the rendered description, children and row inputs across a status change", () => {
    const issue = { id: "issue-1", identifier: "MUL-1", description: "Details", status: "in_review" } as Issue;
    const before = timeline(threads, { issue });
    const after = timeline(threads, { issue: { ...issue, status: "done" } });
    const header = (list: typeof before) => list.ListHeaderComponent.props.children;
    expect(header(after)[0]).not.toBe(header(before)[0]);
    expect(header(after)[1]).toBe(header(before)[1]);
    expect(header(after)[2]).toBe(header(before)[2]);
    expect(after.data).toBe(before.data);
    expect(after.renderItem).toBe(before.renderItem);
    expect(after.keyExtractor).toBe(before.keyExtractor);
    expect(after.onScroll).toBe(before.onScroll);
    expect(after.onScrollBeginDrag).toBe(before.onScrollBeginDrag);
    expect(after.maintainVisibleContentPosition).toBe(before.maintainVisibleContentPosition);
    const edited = timeline(threads, { issue: { ...issue, description: "Edited" } });
    expect(header(edited)[2]).not.toBe(header(after)[2]);
  });

  it("uses separate recycler pools and stable row keys for mixed timelines", () => {
    lastViewed.mockReturnValue(threads[0]!.created_at);
    const list = timeline([
      { ...threads[0]!, resolved_at: "2026-11-15T19:00:00Z" }, ...threads.slice(1),
      { ...root, type: "activity", id: "activity-1" },
    ]);
    expect(list.data.map(list.getItemType)).toEqual([
      "resolved_comment", "divider", "comment", "expand", "comment", "comment", "comment", "activity",
    ]);
    expect(list.data.map(list.keyExtractor)).toEqual(list.ids);
  });

  it("keeps a stable scroll callback when new comments arrive and clears the chip at the bottom", () => {
    const first = timeline([root]);
    const scroll = (y: number) => first.onScroll({ nativeEvent: {
      contentOffset: { y }, contentSize: { height: 900 }, layoutMeasurement: { height: 400 },
    } });
    scroll(0);
    const updated = timeline([root, notice]);
    expect(updated.onScroll).toBe(first.onScroll);
    expect(updated.chip?.count).toBe(1);
    scroll(500);
    expect(timeline([root, notice]).chip).toBeUndefined();
  });

  it("puts children before the Android description and jumps across a header-only issue", () => {
    const ref = { current: null as TimelineHandle | null };
    const list = timeline([], { ref });
    expect(list.header.slice(0, 4)).toEqual([
      "IssueHeaderCard", "IssueChildren", "IssueDescription", "IssueReactionRow",
    ]);
    const native = { scrollToTop: vi.fn(), scrollToEnd: vi.fn(), scrollToIndex: vi.fn() };
    list.ref.current = native;
    clearSelection.mockClear();
    ref.current!.jumpToTop();
    expect(native.scrollToTop).toHaveBeenCalledWith({ animated: true });
    ref.current!.jumpToBottom();
    expect(native.scrollToEnd).toHaveBeenCalledWith({ animated: true });
    expect(clearSelection).toHaveBeenCalledTimes(2);
  });

  it("counts only comment threads, keeps activity and restores complete threads on tap", () => {
    const activity: TimelineEntry = { ...root, type: "activity", id: "activity" };
    const nested = { ...reply, id: "nested", parent_id: reply.id };
    const five = [...threads.slice(0, 3), activity, ...threads.slice(3, 5), reply, nested];
    expect(timeline(five).ids).toEqual([
      "thread-0", "thread-1", "thread-2", "activity", "thread-3", "thread-4",
    ]);
    const six = [...five, threads[5]!];
    expect(timeline(six).ids).toContain("thread-2");
    runner.reset();
    expect(timeline(six).data[2]).toEqual({ kind: "expand", count: 1 });
    const seven = [...six, threads[6]!];
    expect(timeline(seven).ids).toContain("thread-3");
    runner.reset();
    const folded = timeline(seven);
    expect(folded.ids).toEqual(["thread-0", "thread-1", "expand", "activity", "thread-4", "thread-5", "thread-6"]);
    expect(folded.data[2]).toEqual({ kind: "expand", count: 2 });
    const button = folded.renderRow("expand");
    expect(button.type).toBe("Button");
    button.props.onPress();
    const expanded = timeline([...seven, { ...root, id: "new" }]);
    expect(expanded.ids).toEqual([
      "thread-0", "thread-1", "thread-2", "activity", "thread-3", "thread-4", "thread-5", "thread-6", "new",
    ]);
    expect(expanded.renderRow("thread-2").props.replies).toEqual([reply, nested]);
  });

  it("marks a partially unread fold and restores the exact boundary after expansion", () => {
    lastViewed.mockReturnValue(threads[2]!.created_at);
    const folded = timeline(threads);
    expect(folded.ids.slice(2, 4)).toEqual(["divider", "expand"]);
    folded.renderRow("expand").props.onPress();
    expect(timeline(threads).ids.slice(2, 5)).toEqual(["thread-2", "divider", "thread-3"]);
  });

  it("reveals a linked reply in the middle and positions the list after the unread marker", () => {
    lastViewed.mockReturnValue(threads[1]!.created_at);
    const options = { highlightCommentId: "task-1" };
    const cached = timeline(threads, options);
    expect(cached.ids.slice(2, 4)).toEqual(["divider", "expand"]);
    const entries = [...threads, reply];
    const loaded = timeline(entries, options);
    expect(loaded.initialScrollIndex).toBe(3);
    expect(loaded.ids[3]).toBe("thread-2");
    expect(loaded.renderRow("thread-2").props.highlightedCommentId).toBe(reply.id);
    vi.advanceTimersByTime(5000);
    expect(timeline(entries, options).ids).toEqual(loaded.ids);
  });

  it.each([0, 500])("jumps to replies arriving in a folded thread at scroll offset %i", (y) => {
    const options = { highlightCommentId: "thread-6" };
    const folded = timeline(threads, options);
    expect(folded.ids).toContain("expand");
    expect(folded.initialScrollIndex).toBe(5);
    folded.onScroll({ nativeEvent: {
      contentOffset: { y }, contentSize: { height: 900 }, layoutMeasurement: { height: 400 },
    } });
    const updated = timeline([...threads, reply], options);
    expect(updated.renderRow("thread-2").props.replies).toEqual([reply]);
    expect(updated.chip?.count).toBe(1);
    const native = { scrollToTop: vi.fn(), scrollToEnd: vi.fn(), scrollToIndex: vi.fn() };
    updated.ref.current = native;
    updated.chip!.onPress();
    expect(native.scrollToIndex).toHaveBeenCalledWith({ index: 2, animated: true });
    expect(timeline([...threads, reply], options).chip).toBeUndefined();
  });

  it("keeps other unread threads and a new root reachable after jumping to a reply", () => {
    timeline(threads);
    const secondReply = { ...reply, id: "second-reply", parent_id: threads[3]!.id };
    const entries = [...threads, reply, secondReply, { ...root, id: "new-root" }];
    const list = timeline(entries);
    const native = { scrollToTop: vi.fn(), scrollToEnd: vi.fn(), scrollToIndex: vi.fn() };
    list.ref.current = native;
    expect(list.chip?.count).toBe(3);
    list.chip!.onPress();
    expect(native.scrollToIndex).toHaveBeenCalledWith({ index: 2, animated: true });
    const second = timeline([...entries]);
    expect(second.chip?.count).toBe(2);
    second.chip!.onPress();
    expect(native.scrollToIndex).toHaveBeenCalledWith({ index: 3, animated: true });
    const last = timeline([...entries]);
    expect(last.chip?.count).toBe(1);
    last.chip!.onPress();
    expect(native.scrollToEnd).toHaveBeenCalledOnce();
    expect(timeline(entries).chip).toBeUndefined();
  });

  it("keeps the iOS header order and full thread list", () => {
    platform.OS = "ios";
    const list = timeline(threads);
    expect(list.header.slice(0, 4)).toEqual([
      "IssueHeaderCard", "IssueDescription", "IssueReactionRow", "IssueChildren",
    ]);
    expect(list.ids).toEqual(threads.map((thread) => thread.id));
  });

  it("highlights a failure notice that arrives in a thread after a cached timeline opens", () => {
    expect(open([root])).toEqual({ rows: 1, highlight: null });
    expect(open([root, notice])).toEqual({ rows: 1, highlight: "failure-notice" });
  });

  it("highlights once per opening", () => {
    expect(open([root, notice]).highlight).toBe("failure-notice");
    vi.advanceTimersByTime(5000);
    expect(open([root, notice]).highlight).toBeNull();
    expect(open([root, { ...notice }]).highlight).toBeNull();
    expect(open([root, notice], "tap-2").highlight).toBe("failure-notice");
  });

  it("counts live new replies and clears a deleted reply target without losing descendants", () => {
    timeline([root]).onScroll({ nativeEvent: {
      contentOffset: { y: 0 }, contentSize: { height: 900 }, layoutMeasurement: { height: 400 },
    } });
    const child = { ...notice, id: "child", parent_id: notice.id };
    const count = (entries: TimelineEntry[]) => timeline(entries).chip?.count ?? 0;
    expect(count([root, notice, child])).toBe(2);
    useReplyTargetStore.getState().setTarget({ commentId: notice.id, actorName: "Author", preview: "Message" });
    const deleted_at = "2026-11-16T00:00:00Z";
    expect(count([{ ...root, deleted_at }, notice, child])).toBe(2);
    expect(useReplyTargetStore.getState().target?.commentId).toBe(notice.id);
    expect(count([{ ...root, deleted_at }, { ...notice, deleted_at }, child])).toBe(1);
    expect(useReplyTargetStore.getState().target).toBeNull();
    expect(count([])).toBe(0);
  });

  it("keeps link/copy taps available while the keyboard is open and clears selection on page scroll", () => {
    const tree = runner.render(TimelineList, {
      issue: { id: "issue-1", description: "" } as Issue,
      entries: [root],
      timelineLoading: false,
      refreshing: false,
      onRefresh: () => {},
    });
    const list = findList(tree)! as ReactElement<{
      keyboardShouldPersistTaps: string;
      keyboardDismissMode: string;
      onScrollBeginDrag: () => void;
      onMomentumScrollBegin: () => void;
    }>;
    expect(list.props.keyboardShouldPersistTaps).toBe("handled");
    expect(list.props.keyboardDismissMode).toBe("on-drag");
    clearSelection.mockClear();
    list.props.onScrollBeginDrag();
    list.props.onMomentumScrollBegin();
    expect(clearSelection).toHaveBeenCalledTimes(2);
  });
});
