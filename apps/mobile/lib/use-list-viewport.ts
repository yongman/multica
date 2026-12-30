import { useCallback, useLayoutEffect, useRef } from "react";
import { Platform, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import type { FlashListRef } from "@shopify/flash-list";

type WidthSource = "layout" | "content";

function initialMetrics() {
  return {
    height: 0, width: 0, content: 0, contentWidth: 0, offset: 0,
    hidden: false, pinned: false, reflow: false, rowsChanged: false,
    gutter: 0,
    pendingWidths: new Map<number, { source: WidthSource; follow: boolean }>(),
    confirmedTail: null as { index: number; bottom: number } | null,
  };
}

type Metrics = ReturnType<typeof initialMetrics>;

function cancelResize(state: Metrics) {
  state.reflow = false;
  for (const pending of state.pendingWidths.values()) pending.follow = false;
}

// Several outer layouts may arrive before any of their content measurements
// (or vice versa). Pair them in outer coordinates using the last settled gap.
function observeWidth(state: Metrics, source: WidthSource, width: number) {
  const pending = state.pendingWidths;
  if (!pending.size) state.gutter = state.width && state.contentWidth ? state.width - state.contentWidth : 0;
  const outer = Math.round(source === "layout" ? width : width + state.gutter);
  const first = pending.get(outer);
  if (first && first.source !== source) {
    pending.delete(outer);
    if (source === "content") state.reflow = first.follow;
    // The native event stream may coalesce intermediate widths. Once both
    // sides reach the same width, older unmatched entries are obsolete.
    const other = source === "content" ? state.width : state.contentWidth + state.gutter;
    if (outer === Math.round(other)) pending.clear();
    return;
  }
  // A previous data commit may have coalesced into a row of the same
  // height, with no content callback. Start from the current pin.
  pending.set(outer, { source, follow: state.pinned });
  state.reflow = state.pinned;
}

/** Keep the last visible anchor while Android resizes the list. Only a chat
 * append uses the more generous near-bottom threshold. */
export function useListViewport<Item>(
  identity?: string,
  layout?: string,
  rowsKey?: string,
  followGrowth = false,
  data?: readonly unknown[],
) {
  const listRef = useRef<FlashListRef<Item>>(null);
  const metrics = useRef(initialMetrics());
  useLayoutEffect(() => {
    metrics.current = initialMetrics();
  }, [identity]);

  // Keep a width reflow pinned across all card measurements for this
  // snapshot. A new thread, fold or edit ends the timeline resize policy.
  const previous = useRef({ rowsKey, layout, data });
  useLayoutEffect(() => {
    const state = metrics.current;
    const prior = previous.current;
    previous.current = { rowsKey, layout, data };
    if (prior.rowsKey === rowsKey && prior.data === data) {
      // An earlier row change may have committed without a size event.
      // A new mode starts from the live pin unless a width pair already
      // owns the decision (including a cancellation).
      if (prior.layout !== layout && !state.pendingWidths.size) {
        state.reflow = state.pinned;
      }
      return;
    }
    // Scope suppression to the structural update. An equal-size ID change
    // emits no size callback, but the next data revision can grow normally.
    state.rowsChanged = prior.rowsKey !== rowsKey && state.content > 0;
    cancelResize(state);
    state.confirmedTail = null;
  }, [layout, rowsKey, data]);

  // Images in earlier cells can move the last row without resizing it.
  const trackConfirmation = useCallback((index: number) => {
    const state = metrics.current;
    if (!state.pinned || !state.rowsChanged) return;
    const row = listRef.current?.getLayout?.(index);
    if (row) state.confirmedTail = { index, bottom: row.y + row.height };
  }, []);

  const cancelReflow = useCallback(() => {
    cancelResize(metrics.current);
  }, []);

  const onContentSizeChange = useCallback((width: number, height: number) => {
    const state = metrics.current;
    // An intermediate zero content size can precede the zero viewport.
    if (height <= 0) return;
    // Compare like measurements. A split resize can deliver the rewrapped
    // content before the outer layout, and FlashList has its own gutters.
    if (state.contentWidth > 0 && width > 0 && width !== state.contentWidth) {
      observeWidth(state, "content", width);
    }
    const tail = state.confirmedTail;
    const row = tail && listRef.current?.getLayout(tail.index);
    const tailGrew = tail && row && row.y + row.height > tail.bottom;
    const follow = state.reflow || (followGrowth && (!state.rowsChanged || tailGrew) && height > state.content);
    state.confirmedTail = null;
    if (width > 0) state.contentWidth = width;
    state.content = height;
    state.rowsChanged = false;
    if (state.hidden) return;
    if (follow && state.pinned && height > state.offset + state.height) {
      listRef.current?.getNativeScrollRef()?.scrollToEnd({ animated: false });
      state.offset = height - state.height;
    }
    state.pinned = state.offset + state.height >= height - 1;
  }, [followGrowth]);
  const onScroll = useCallback(({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = nativeEvent;
    const state = metrics.current;
    // Scroll events for a resized view can arrive before its layout event.
    if (state.hidden || !contentSize.height || Math.abs(state.height - layoutMeasurement.height) > 1) return;
    if (state.pinned && contentOffset.y === state.offset && contentSize.height > state.content) return;
    state.offset = contentOffset.y;
    state.content = contentSize.height;
    if (!state.contentWidth) state.contentWidth = contentSize.width;
    state.pinned = state.offset + state.height >= state.content - 1;
    if (!state.pinned) cancelResize(state);
  }, []);
  const onLayout = useCallback(({ nativeEvent }: LayoutChangeEvent) => {
    const next = nativeEvent.layout.height;
    const state = metrics.current;
    if (next <= 0) {
      state.hidden = true;
      return;
    }
    const width = nativeEvent.layout.width;
    if (width > 0 && state.width > 0 && width !== state.width) {
      observeWidth(state, "layout", width);
    }
    if (width > 0) state.width = width;
    const end = Math.max(0, state.content - next);
    if (state.pinned && end > 0 && (state.hidden || next < state.height)) {
      // The native end includes headers, footers and padding. FlashList's
      // index-based scrollToEnd defers the final scroll past this frame.
      listRef.current?.getNativeScrollRef()?.scrollToEnd({ animated: false });
      state.offset = end;
    }
    state.height = next;
    state.hidden = false;
    state.offset = Math.min(state.offset, end);
    state.pinned = state.content > 0 && state.offset >= end - 1;
  }, []);
  const followAppend = useCallback(() => {
    const state = metrics.current;
    if (Platform.OS !== "android" || state.hidden || !state.height) return;
    if (state.content - state.offset - state.height <= state.height * 0.2) {
      listRef.current?.scrollToEnd({ animated: true });
    }
  }, []);
  const viewport = Platform.OS === "android" ? { onLayout, onContentSizeChange, onScroll } : {};
  return { listRef, viewport, followAppend, cancelReflow, trackConfirmation };
}
