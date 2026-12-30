import { useCallback, useLayoutEffect, useRef } from "react";
import { Platform, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import type { FlashListRef } from "@shopify/flash-list";

function initialMetrics() {
  return {
    height: 0, width: 0, content: 0, contentWidth: 0, offset: 0,
    hidden: false, pinned: false, reflow: false, rowsChanged: false,
  };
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
  const previous = useRef({ rowsKey, layout });
  useLayoutEffect(() => {
    const state = metrics.current;
    const prior = previous.current;
    previous.current = { rowsKey, layout };
    // Scope suppression to the structural update. An equal-size ID change
    // emits no size callback, but the next data revision can grow normally.
    state.rowsChanged = prior.rowsKey !== rowsKey && state.content > 0;
    state.reflow = !state.rowsChanged && state.pinned && prior.layout !== layout;
  }, [layout, rowsKey, data]);

  const onContentSizeChange = useCallback((width: number, height: number) => {
    const state = metrics.current;
    // An intermediate zero content size can precede the zero viewport.
    if (height <= 0) return;
    // Compare like measurements. A split resize can deliver the rewrapped
    // content before the outer layout, and FlashList has its own gutters.
    const rewrapped = state.contentWidth > 0 && width > 0 && width !== state.contentWidth;
    const follow = state.reflow || rewrapped || (followGrowth && !state.rowsChanged && height > state.content);
    // A width-only notification can precede multiple layout passes.
    state.reflow = (state.reflow || rewrapped) && state.pinned;
    state.contentWidth = width;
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
    if (!state.pinned) state.reflow = false;
  }, []);
  const onLayout = useCallback(({ nativeEvent }: LayoutChangeEvent) => {
    const next = nativeEvent.layout.height;
    const state = metrics.current;
    if (next <= 0) {
      state.hidden = true;
      return;
    }
    const width = nativeEvent.layout.width;
    if (width > 0 && state.width > 0 && width !== state.width && width !== state.contentWidth) {
      state.reflow = state.pinned;
    }
    state.width = width;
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
  return { listRef, viewport, followAppend };
}
