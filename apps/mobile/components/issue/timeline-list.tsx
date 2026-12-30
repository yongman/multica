/**
 * Chronological issue timeline backed by FlashList.
 * Normal opens show the header. Android deep links start at the target thread
 * when available. MVCP keeps the viewport stable as asynchronous
 * Markdown, images, and WebSocket patches change row heights.
 *
 * Avoid repeated scrollToEnd calls during content resizing: they can override
 * user scrolling. New replies use the explicit jump-to-new chip instead of
 * automatically following appends. Item separators provide spacing between rows.
 */
import { memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import { IssueChildren } from "./issue-children";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  RefreshControl,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ViewToken,
} from "react-native";
import type { ComposerLayout } from "@/components/composer/message-composer";
import { useListViewport } from "@/lib/use-list-viewport";
import { FlashList, useRecyclingState } from "@shopify/flash-list";
import { Ionicons } from "@expo/vector-icons";
import { useQuery } from "@tanstack/react-query";
import type { Issue, TimelineEntry } from "@multica/core/types";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { IssueHeaderCard } from "./issue-header-card";
import { IssueDescription } from "./issue-description";
import { IssueReactionRow } from "./issue-reaction-row";
import { ActivityRow } from "./activity-row";
import { CommentCard } from "./comment-card";
import { useLastViewedStore } from "@/data/stores/last-viewed-store";
import { coalesceTimeline } from "@/lib/timeline-coalesce";
import { buildTimelineRows, type TimelineRow } from "@/lib/timeline-thread";
import { ImageSequenceProvider } from "@/lib/markdown/image-sequence";
import { issueAttachmentsOptions } from "@/data/queries/issues";
import { useWorkspaceStore } from "@/data/workspace-store";
import type { ImageSequenceBlock } from "@multica/core/attachments/image-sequence";
import { useColorScheme } from "@/lib/use-color-scheme";
import { THEME } from "@/lib/theme";
import { useT } from "@/lib/i18n";
import { isDeletedComment } from "@multica/core/issues/comment-deletion";
import { useReplyTargetStore } from "@/data/stores/reply-target-store";
import { useCommentSelectStore } from "@/data/comment-select-store";
import { resolveTimelineHighlight } from "@/lib/inbox-display";

export interface TimelineHandle {
  jumpToTop: () => void;
  jumpToBottom: () => void;
}

interface Props {
  ref?: Ref<TimelineHandle>;
  layout?: ComposerLayout;
  issue: Issue;
  entries: TimelineEntry[] | undefined;
  timelineLoading: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  /** Inbox deep-link target. Root comment id OR reply id — replies live
   *  inline inside their parent's CommentCard, so a reply target scrolls
   *  to the parent's row and the card highlights the matching child. */
  highlightCommentId?: string;
  /** Per-tap nonce. Re-tapping the same inbox row produces the same
   *  `highlightCommentId` but a fresh nonce, which re-triggers the
   *  scroll-and-flash effect (without this, identical props short-circuit). */
  highlightNonce?: string;
}

/** How long the flash stays "claimed" before we let a new highlight take
 *  over. The fade-out itself is driven by the Reanimated sequence inside
 *  CommentCard; this is just the upstream gate. 5s gives the user time
 *  to land at the bottom, realise the target is an older comment, and
 *  scroll up to it — the overlay still fires when the row mounts. */
const HIGHLIGHT_HOLD_MS = 5000;

/** Pixel slack at the bottom edge — inside this band we treat the user as
 *  "already at bottom" so the new-comment chip doesn't fire for entries
 *  the user is already about to see. */
const AT_BOTTOM_SLACK_PX = 80;

type TimelineItem = TimelineRow | { kind: "divider" } | { kind: "expand"; count: number };

const FIRST_THREADS = 2;
const RECENT_THREADS = 3;

const headerStyle = { marginBottom: 4 };
const contentStyle = { paddingBottom: 16 };
const compactContentStyle = { paddingBottom: 0 };

function itemKey(item: TimelineItem) {
  return "kind" in item ? item.kind : item.entry.id;
}

function itemType(item: TimelineItem) {
  if ("kind" in item) return item.kind;
  if (item.entry.type !== "comment") return "activity";
  return item.entry.resolved_at ? "resolved_comment" : "comment";
}

function clearSelection() {
  useCommentSelectStore.getState().clear();
}

function middleThreads(rows: TimelineRow[]) {
  return rows.filter((row) => row.entry.type === "comment").slice(FIRST_THREADS, -RECENT_THREADS);
}

export const TimelineList = memo(function TimelineList({
  ref,
  layout = "standard",
  issue,
  entries,
  timelineLoading,
  refreshing,
  onRefresh,
  highlightCommentId,
  highlightNonce,
}: Props) {
  const { t } = useT("issues");
  // Top-level selection subscription gates the outer "tap-outside-to-dismiss"
  // Pressable below. When null, the Pressable stays disabled and every tap
  // passes through to comment cards / chip rows / reactions normally.
  const selecting = useCommentSelectStore((s) => !!s.selectingId);

  // Group replies before counting threads so a fold never splits a conversation.
  const data = useMemo<TimelineRow[]>(() => {
    if (!entries) return [];
    return buildTimelineRows(coalesceTimeline(entries));
  }, [entries]);

  // Every image on this screen, in render order: the description first, then
  // each comment row with its replies (MUL-5752). Tapping any of them opens
  // the lightbox at its real position so a swipe walks to the next.
  //
  // Share a single attachment observer across the description and every reply.
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const { data: issueAttachments } = useQuery(
    issueAttachmentsOptions(wsId, issue.id),
  );
  const imageBlocks = useMemo<ImageSequenceBlock[]>(() => {
    const blocks: ImageSequenceBlock[] = [
      { content: issue.description, attachments: issueAttachments },
    ];
    for (const row of data) {
      if (row.entry.type !== "comment") continue;
      blocks.push({
        content: row.entry.content,
        attachments: row.entry.attachments,
      });
      for (const reply of row.replies) {
        blocks.push({ content: reply.content, attachments: reply.attachments });
      }
    }
    return blocks;
  }, [issue.description, issueAttachments, data]);

  // Gates single-shot per (commentId, nonce) tuple. Re-tap from inbox
  // bumps the nonce → ref no longer matches → effect re-fires.
  const lastStampRef = useRef<string | null>(null);
  const [highlight, setHighlight] = useState<{ id: string; stamp: string } | null>(null);
  const highlightedId = highlight?.id ?? null;

  // ── "New since last view" divider ─────────────────────────────────────
  // Snapshot the last-viewed timestamp ONCE on mount. Subsequent WS
  // appends shouldn't shift the divider — the user wants a stable
  // "where I was when I came back" boundary. The store update happens on
  // unmount, gated on the user having actually scrolled past the divider.
  const [lastViewedSnapshot] = useState(
    () => useLastViewedStore.getState().getLastViewed(issue.id) ?? null,
  );
  const dividerAnchor = useMemo(
    () => lastViewedSnapshot && data.find((row) => row.entry.created_at > lastViewedSnapshot),
    [data, lastViewedSnapshot],
  );
  const dividerScrolledPastRef = useRef(false);

  // A cached timeline can open without the target and gain it on refresh,
  // possibly as a reply that leaves the row count unchanged, so the
  // highlight is consumed only once its row exists.
  const highlightTarget = useMemo(
    () =>
      highlightCommentId && entries
        ? resolveTimelineHighlight(entries, highlightCommentId)
        : null,
    [entries, highlightCommentId],
  );

  const targetRow = useMemo(
    () => Platform.OS === "android" && highlightTarget
      ? data.find(({ entry, replies }) =>
          entry.id === highlightTarget || replies.some((reply) => reply.id === highlightTarget))
      : undefined,
    [data, highlightTarget],
  );
  // FlashList applies its initial position once. Re-arm it if a refresh
  // resolves an inbox target that was missing from the cached timeline.
  const flashListKey =
    highlightCommentId && data.length
      ? `hl-${highlightNonce ?? "0"}-${targetRow?.entry.id ?? "end"}`
      : "list";

  // Only fold threads from the opening snapshot. Appending a new root must
  // not remove a recent thread from under the reader.
  // Capture both cached and cold openings without a second render. Reuse the
  // fold for later timeline appends and reset it only for a new data set.
  const [foldedIds, setFoldedIds] = useRecyclingState(() => {
    if (Platform.OS !== "android" || !entries) return new Set<string>();
    const ids = new Set(middleThreads(data).map((row) => row.entry.id));
    if (targetRow && ids.has(targetRow.entry.id)) ids.clear();
    return ids;
  }, [wsId, issue.id, !!entries]);
  const hiddenThreads = useMemo(() => {
    if (!foldedIds.size) return new Set<TimelineRow>();
    const middle = new Set(middleThreads(data).filter((row) => foldedIds.has(row.entry.id)));
    if (targetRow && middle.has(targetRow)) middle.clear();
    return middle;
  }, [data, foldedIds, targetRow]);

  const items = useMemo<TimelineItem[]>(() => {
    if (!dividerAnchor && !hiddenThreads.size) return data;
    const result: TimelineItem[] = [];
    const firstHidden = hiddenThreads.values().next().value;
    // The expand button is the first place to access a folded unread thread.
    const dividerBefore = dividerAnchor && hiddenThreads.has(dividerAnchor) ? firstHidden : dividerAnchor;
    for (const row of data) {
      if (result.length && row === dividerBefore) {
        result.push({ kind: "divider" });
      }
      if (!hiddenThreads.has(row)) {
        result.push(row);
      } else if (row === firstHidden) {
        result.push({ kind: "expand", count: hiddenThreads.size });
      }
    }
    return result;
  }, [data, dividerAnchor, hiddenThreads]);

  // A resize can remeasure several cards. Stop following when the visible
  // threads change, including a prepend that leaves the final ID intact.
  const rowsKey = `${entries?.[0]?.id}:${entries?.length}:${entries?.at(-1)?.id}:${hiddenThreads.size}`;
  const { listRef, viewport, cancelReflow } = useListViewport<TimelineItem>(
    `${issue.id}:${flashListKey}`, layout, rowsKey, false, items,
  );
  const trackScroll = viewport.onScroll;

  useEffect(() => {
    if (!highlightCommentId || !highlightTarget) return;
    const stamp = `${highlightCommentId}:${highlightNonce ?? ""}`;
    if (lastStampRef.current === stamp) return;
    lastStampRef.current = stamp;
    setHighlight({ id: highlightTarget, stamp });
  }, [highlightCommentId, highlightNonce, highlightTarget]);

  useEffect(() => {
    if (!highlight) return;
    const fade = setTimeout(() => setHighlight(null), HIGHLIGHT_HOLD_MS);
    return () => clearTimeout(fade);
  }, [highlight]);

  // ── New-comment-while-reading chip ────────────────────────────────────
  // Replies in folded threads arrive above the viewport, even at the end.
  // Keep their chip until tapped and land on the newly revealed thread.
  const [newCount, setNewCount] = useState(0);
  const unreadReplyIds = useRef(new Set<string>());
  const isAtBottomRef = useRef(true);
  // Rows group replies and retain deleted roots. Track live comment IDs so
  // removing an older comment cannot decrement the count of new replies.
  const seenIds = useRef(new Set<string>());
  const liveIds = useRef(new Set<string>());
  useEffect(() => {
    if (!entries) return;
    const live = new Set<string>();
    let unread = 0;
    for (const entry of entries) {
      if (entry.type !== "comment" || isDeletedComment(entry)) continue;
      live.add(entry.id);
      if (!seenIds.current.has(entry.id)) unread++;
    }
    const { target, clear } = useReplyTargetStore.getState();
    if (target && liveIds.current.has(target.commentId) && !live.has(target.commentId)) clear();
    for (const id of unreadReplyIds.current) {
      if (!live.has(id)) unreadReplyIds.current.delete(id);
    }
    if (liveIds.current.size && hiddenThreads.size) {
      for (const row of hiddenThreads) {
        for (const reply of row.replies) {
          if (live.has(reply.id) && !liveIds.current.has(reply.id)) unreadReplyIds.current.add(reply.id);
        }
      }
      if (unreadReplyIds.current.size) setFoldedIds(new Set());
    }
    liveIds.current = live;
    const caughtUp = isAtBottomRef.current && !unreadReplyIds.current.size;
    if (caughtUp) seenIds.current = live;
    setNewCount(caughtUp ? 0 : unread);
  }, [entries, hiddenThreads, setFoldedIds]);

  const handleScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
      if (layoutMeasurement.height <= 0) return;
      trackScroll?.(e);
      const distFromBottom =
        contentSize.height - (contentOffset.y + layoutMeasurement.height);
      const wasAtBottom = isAtBottomRef.current;
      isAtBottomRef.current = distFromBottom < AT_BOTTOM_SLACK_PX;
      // Reaching the bottom clears the unread-new chip — same iMessage /
      // chat-app semantic: "I've caught up".
      if (!wasAtBottom && isAtBottomRef.current && !unreadReplyIds.current.size) {
        seenIds.current = liveIds.current;
        setNewCount(0);
      }
    },
    [trackScroll],
  );

  const jumpToBottom = useCallback(() => {
    useCommentSelectStore.getState().clear();
    listRef.current?.scrollToEnd({ animated: true });
    if (unreadReplyIds.current.size) return;
    seenIds.current = liveIds.current;
    setNewCount(0);
  }, [listRef]);

  useImperativeHandle(ref, () => ({
    jumpToTop() {
      useCommentSelectStore.getState().clear();
      listRef.current?.scrollToTop({ animated: true });
    },
    jumpToBottom,
  }), [jumpToBottom, listRef]);

  const onJumpToNew = useCallback(() => {
    if (!unreadReplyIds.current.size) return jumpToBottom();
    const index = items.findIndex((item) =>
      "entry" in item && item.replies.some((reply) => unreadReplyIds.current.has(reply.id)));
    const thread = items[index];
    if (!thread || !("entry" in thread)) return;
    useCommentSelectStore.getState().clear();
    isAtBottomRef.current = false;
    listRef.current?.scrollToIndex({ index, animated: true });
    // Visiting this thread leaves other incoming threads and appends unread.
    let read = 0;
    for (const reply of thread.replies) {
      unreadReplyIds.current.delete(reply.id);
      if (liveIds.current.has(reply.id) && !seenIds.current.has(reply.id)) {
        seenIds.current.add(reply.id);
        read++;
      }
    }
    setNewCount((count) => count - read);
  }, [items, jumpToBottom, listRef]);

  // Mark "scrolled past" once the divider row leaves the viewport — used
  // by the unmount effect below to decide whether to bump last-viewed.
  const dividerIndex = useMemo(
    () => items.findIndex((item) => "kind" in item && item.kind === "divider"),
    [items],
  );
  const viewabilityConfig = useMemo(
    () => ({ itemVisiblePercentThreshold: 1 }),
    [],
  );
  const handleViewableItemsChanged = useCallback(
    ({ viewableItems }: { viewableItems: ViewToken[] }) => {
      if (dividerIndex < 0 || !viewableItems.length) return;
      if (dividerScrolledPastRef.current) return;
      const minVisibleIdx = viewableItems.reduce(
        (acc, v) => (v.index != null && v.index < acc ? v.index : acc),
        Number.POSITIVE_INFINITY,
      );
      if (minVisibleIdx > dividerIndex) {
        dividerScrolledPastRef.current = true;
      }
    },
    [dividerIndex],
  );
  // FlashList v2 captures `viewabilityConfigCallbackPairs` at mount —
  // "Changing viewabilityConfig on the fly is not supported." So we wrap
  // the handler in a stable ref-backed forwarder and pass a frozen pairs
  // array. The inner closure tracks the latest items and divider.
  const handlerRef = useRef(handleViewableItemsChanged);
  useEffect(() => {
    handlerRef.current = handleViewableItemsChanged;
  }, [handleViewableItemsChanged]);
  const stableViewabilityHandler = useCallback(
    (info: { viewableItems: ViewToken[] }) => handlerRef.current(info),
    [],
  );
  const [viewabilityCallbackPairs] = useState(() => [
    {
      viewabilityConfig,
      onViewableItemsChanged: stableViewabilityHandler,
    },
  ]);

  // On unmount, mark the issue's timeline as "viewed up to now" if the
  // user has either (a) scrolled past the divider or (b) had no divider
  // because everything was already older than their previous visit.
  // Otherwise leave the snapshot alone so a next visit preserves the
  // "where I was" line.
  const markViewed = useLastViewedStore((s) => s.markViewed);
  useEffect(() => {
    const issueId = issue.id;
    return () => {
      if (!dividerAnchor || dividerScrolledPastRef.current) {
        markViewed(issueId);
      }
    };
    // We intentionally bind the cleanup to the issueId-snapshot only —
    // re-running on `dividerAnchor` changes would lose the original
    // anchor's "scrolled past" state if WS extended the timeline mid-read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [issue.id]);

  const children = useMemo(() => <IssueChildren issueId={issue.id} />, [issue.id]);
  const description = useMemo(() => (
    <IssueDescription description={issue.description} attachments={issueAttachments} />
  ), [issue.description, issueAttachments]);
  const showLoading = timelineLoading && !entries?.length;
  const listHeader = useMemo(() => (
    <View>
      <IssueHeaderCard issue={issue} />
      {Platform.OS === "android" && children}
      {description}
      <IssueReactionRow issue={issue} />
      {Platform.OS !== "android" && children}
      <View
        className={`pt-4 pb-2 border-t border-border ${Platform.OS === "android" ? "mx-4" : "px-4"}`}
      >
        <Text className="text-xs uppercase tracking-wider text-muted-foreground font-medium">
          {t("detail.activity")}
        </Text>
      </View>
      {showLoading && (
        <View className="py-6 items-center justify-center">
          <ActivityIndicator />
        </View>
      )}
    </View>
  ), [issue, children, description, showLoading, t]);
  const tightTail = layout === "singleRow" ? items.at(-1) : undefined;
  const renderItem = useCallback(({ item }: { item: TimelineItem }) => {
    if ("kind" in item) {
      if (item.kind === "divider") return <UnreadDivider />;
      return (
        <Button
          variant="outline"
          className="mx-4 min-h-11 h-auto rounded-xl"
          onPress={() => setFoldedIds(new Set())}
        >
          <Text>{t("detail.expand_threads", { count: item.count })}</Text>
        </Button>
      );
    }
    if (item.entry.type !== "comment") return <ActivityRow entry={item.entry} />;
    const highlighted = highlightedId && (item.entry.id === highlightedId ||
      item.replies.some((reply) => reply.id === highlightedId));
    return (
      <CommentCard
        entry={item.entry}
        tight={item === tightTail}
        onToggleThread={cancelReflow}
        replies={item.replies}
        issueId={issue.id}
        issueIdentifier={issue.identifier}
        attachments={issueAttachments}
        highlightedCommentId={highlighted ? highlightedId : null}
      />
    );
  }, [t, issue.id, issue.identifier, issueAttachments, highlightedId, setFoldedIds, tightTail, cancelReflow]);
  const fromBottom = !!highlightCommentId && !targetRow;
  const positioning = useMemo(() => ({ startRenderingFromBottom: fromBottom }), [fromBottom]);
  const refreshControl = useMemo(() => (
    <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />
  ), [refreshing, onRefresh]);

  return (
    <ImageSequenceProvider blocks={imageBlocks}>
    <View className="flex-1">
      {/* Outer Pressable owns the "tap anywhere outside the selected
          comment to exit text-selection mode" gesture. Disabled when
          no comment is selected → layout-only wrapper, every tap passes
          through to cells / chips / reactions. Active state captures any
          tap that didn't fire an inner Pressable — selecting CommentBody
          renders without its own Pressable wrapper (see comment-card.tsx
          `if (isSelecting) return body;`), so taps on the selected
          comment dismiss too, matching iOS Notes / iMessage. Scroll
          gestures are unaffected. */}
      <Pressable
        onPress={selecting ? clearSelection : undefined}
        disabled={!selecting}
        style={{ flex: 1 }}
      >
      <FlashList
        key={flashListKey}
        ref={listRef}
        data={items}
        keyExtractor={itemKey}
        getItemType={itemType}
        ListHeaderComponent={listHeader}
        // Drag-to-dismiss keyboard — when the user scrolls the timeline
        // while the composer keyboard is up, the keyboard slides down
        // interactively (iMessage / WhatsApp / Slack idiom). Pairs with the
        // composer's `onBlur` → auto-collapse to pill: scroll dismisses
        // keyboard → TextInput blurs → composer collapses if empty.
        keyboardDismissMode="on-drag"
        // Tap-on-row inside the list (long-press a comment, tap a
        // reaction) should still register even when the keyboard is up.
        keyboardShouldPersistTaps="handled"
        initialScrollIndex={targetRow ? items.indexOf(targetRow) : undefined}
        maintainVisibleContentPosition={positioning}
        // "Activity" is a section heading, not a sibling row — it should
        // hug the first entry the way iOS Settings / Linear sections do.
        // 4 px is just enough breathing room without making the heading
        // float above the list. (12 px = row-to-row gap, wrong here.)
        ListHeaderComponentStyle={headerStyle}
        ItemSeparatorComponent={RowSeparator}
        renderItem={renderItem}
        onLayout={viewport.onLayout}
        onContentSizeChange={viewport.onContentSizeChange}
        onScroll={handleScroll}
        scrollEventThrottle={16}
        // Any user-initiated scroll exits comment text-selection mode —
        // matches iMessage's behavior where scrolling implicitly commits /
        // dismisses the selection caret. Hooks both drag-start and the
        // momentum kick after a flick so a fast scroll can't escape.
        onScrollBeginDrag={clearSelection}
        onMomentumScrollBegin={clearSelection}
        viewabilityConfigCallbackPairs={viewabilityCallbackPairs}
        refreshControl={refreshControl}
        contentContainerStyle={layout === "standard" ? contentStyle : compactContentStyle}
      />
      </Pressable>
      {newCount > 0 ? (
        <NewCommentChip count={newCount} onPress={onJumpToNew} />
      ) : null}
    </View>
    </ImageSequenceProvider>
  );
});

/**
 * 12 px vertical gap between every timeline row. FlashList ignores
 * `gap-*` on `contentContainer`, so the spacing is supplied via this
 * separator component — same pattern as chat-message-list.tsx.
 */
function RowSeparator() {
  return <View style={{ height: 12 }} />;
}

/**
 * Horizontal rule + "New" pill spanning the row width. Drawn between the
 * last entry the user had seen on their previous visit and the first one
 * they haven't. Mirrors Slack / iMessage / Things' "unread divider"
 * idiom — a passive visual mark, not interactive (no tap-to-dismiss; it
 * disappears the next time the user scrolls past and unmounts the screen).
 */
function UnreadDivider() {
  const { t } = useT("issues");
  return (
    <View className="flex-row items-center gap-2 px-4">
      <View className="flex-1 h-px bg-destructive/40" />
      <Text className="text-[10px] uppercase tracking-wider font-medium text-destructive">
        {t("new_badge")}
      </Text>
      <View className="flex-1 h-px bg-destructive/40" />
    </View>
  );
}

/**
 * Floating "↓ N new" chip pinned above the composer area. Surfaces WS
 * arrivals the user can't currently see because they're scrolled up.
 * Tapping visits a newly revealed thread or the end of the list.
 *
 * Positioned absolute bottom-center inside the parent <View flex-1> wrap;
 * doesn't overlap content because the timeline's `contentContainer`
 * already has its own bottom padding for breathing room above the
 * composer hand-off.
 */
function NewCommentChip({
  count,
  onPress,
}: {
  count: number;
  onPress: () => void;
}) {
  const { colorScheme } = useColorScheme();
  const { t } = useT("issues");
  const fg = THEME[colorScheme].primaryForeground;
  return (
    <Pressable
      onPress={onPress}
      className="absolute bottom-3 self-center px-3.5 py-1.5 rounded-full bg-primary active:opacity-80 flex-row items-center gap-1.5"
      accessibilityRole="button"
      accessibilityLabel={t("jump_a11y", { count })}
      style={{
        // shadow comes from system, not Tailwind — keeps the chip readable
        // against either light or dark timeline content beneath.
        shadowColor: "#000",
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.18,
        shadowRadius: 6,
        elevation: 4,
      }}
    >
      <Ionicons name="arrow-down" size={14} color={fg} />
      <Text className="text-xs font-semibold text-primary-foreground">
        {t("jump_new", { count })}
      </Text>
    </Pressable>
  );
}
