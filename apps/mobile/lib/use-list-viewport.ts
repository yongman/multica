import { useCallback, useLayoutEffect, useRef } from "react";
import { Platform, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import type { FlashListRef } from "@shopify/flash-list";

function initialMetrics() {
  return { height: 0, content: 0, offset: 0, hidden: false, pinned: false, reflow: false };
}

/** Keep the last visible anchor while Android resizes the list. Only a chat
 * append uses the more generous near-bottom threshold. */
export function useListViewport<Item>(identity?: string, layout?: string, tailId?: string) {
  const listRef = useRef<FlashListRef<Item>>(null);
  const metrics = useRef(initialMetrics());
  useLayoutEffect(() => {
    metrics.current = initialMetrics();
  }, [identity]);

  // The last card, padding and notices can resize after the viewport.
  // Reconcile the next content measurement for the same tail only.
  const previousTail = useRef(tailId);
  useLayoutEffect(() => {
    const state = metrics.current;
    state.reflow = previousTail.current === tailId && state.pinned && state.content > 0;
    previousTail.current = tailId;
  }, [layout, tailId]);

  const onContentSizeChange = useCallback((_width: number, height: number) => {
    const state = metrics.current;
    // An intermediate zero content size can precede the zero viewport.
    if (height <= 0) return;
    state.content = height;
    if (state.hidden) return;
    if (state.reflow && state.pinned && height > state.offset + state.height) {
      listRef.current?.getNativeScrollRef()?.scrollToEnd({ animated: false });
      state.offset = height - state.height;
    }
    state.reflow = false;
    state.pinned = state.offset + state.height >= height - 1;
  }, []);
  const onScroll = useCallback(({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = nativeEvent;
    const state = metrics.current;
    // Scroll events for a resized view can arrive before its layout event.
    if (state.hidden || !contentSize.height || Math.abs(state.height - layoutMeasurement.height) > 1) return;
    state.offset = contentOffset.y;
    state.content = contentSize.height;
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
    state.pinned = state.offset >= end - 1;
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
