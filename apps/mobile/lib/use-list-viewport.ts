import { useCallback, useRef } from "react";
import { Platform, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import type { FlashListRef } from "@shopify/flash-list";

/** Follow the bottom edge across Android viewport changes only. Appends,
 * image loads and scrolling through older rows retain the list's own policy. */
export function useListViewport<Item>() {
  const listRef = useRef<FlashListRef<Item>>(null);
  const metrics = useRef({ height: 0, content: 0, offset: 0 });
  const onContentSizeChange = useCallback((_width: number, height: number) => {
    metrics.current.content = height;
  }, []);
  const onScroll = useCallback(({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = nativeEvent;
    const previous = metrics.current;
    // A scroll event for a resized view can arrive before its layout event.
    if (Math.abs(previous.height - layoutMeasurement.height) > 1) return;
    previous.offset = contentOffset.y;
    previous.content = contentSize.height;
  }, []);
  const onLayout = useCallback(({ nativeEvent }: LayoutChangeEvent) => {
    const next = nativeEvent.layout.height;
    const previous = metrics.current;
    const pinned = previous.offset + previous.height >= previous.content - 1;
    if (next < previous.height && next > 0 && previous.content > next && pinned) {
      // The native end includes list headers, footers and padding. FlashList's
      // index-based scrollToEnd defers the final scroll past this frame.
      listRef.current?.getNativeScrollRef()?.scrollToEnd({ animated: false });
      previous.offset = previous.content - next;
    }
    previous.height = next;
    previous.offset = Math.min(previous.offset, Math.max(0, previous.content - next));
  }, []);
  const viewport = Platform.OS === "android" ? { onLayout, onContentSizeChange, onScroll } : {};
  return { listRef, viewport };
}
