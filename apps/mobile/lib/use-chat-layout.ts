import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { Platform, type LayoutChangeEvent } from "react-native";
import { useIsFocused, useNavigation } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { chatLayout } from "./chat-layout";

// Single-row editor, last Markdown line, gap, timing caption and notice.
const minimumHeight = 32 + 20 + 2 + 16 + 20;

function needsTitleSpace(height: number, hidden: boolean, titleHeight: number) {
  // Restore only when the transcript still fits with the title back.
  return height < minimumHeight + (hidden ? titleHeight + 2 : 0);
}

/** Measure inside keyboard padding. Moving the tabs into history must not
 * change the measured frame or the height used to decide when they fit. */
export function useChatLayout(headerHeight?: number) {
  const navigation = useNavigation();
  const focused = useIsFocused();
  const { top } = useSafeAreaInsets();
  const nativeHeader = headerHeight !== undefined;
  const [needsSpace, setNeedsSpace] = useState(false);
  const hideHeader = needsSpace && (!nativeHeader || focused);
  const titleHeight = useRef(0);
  const measureHeader = useCallback(({ nativeEvent }: LayoutChangeEvent) => {
    // The tab's header is a sibling in the same coordinate system.
    if (!hideHeader) titleHeight.current = Math.max(0, nativeEvent.layout.y - top);
  }, [hideHeader, top]);
  useLayoutEffect(() => {
    if (!nativeHeader || !hideHeader) return;
    navigation.setOptions({ headerShown: false });
    return () => navigation.setOptions({ headerShown: true });
  }, [hideHeader, nativeHeader, navigation]);

  const frame = useRef({ height: Infinity, tabs: 0 });
  // A retained tab can receive its final IME/Tab layout while offscreen.
  // Reconcile that measurement on focus even if RN coalesces the next frame.
  useLayoutEffect(() => {
    if (Platform.OS !== "android" || !focused || nativeHeader) return;
    const height = frame.current.height;
    const title = titleHeight.current;
    setNeedsSpace(hidden => needsTitleSpace(height, hidden, title));
  }, [focused, nativeHeader]);
  const [layout, setLayout] = useState(() => chatLayout(Infinity));
  const update = useCallback(() => {
    const next = chatLayout(frame.current.height, frame.current.tabs);
    setLayout(previous =>
      previous.composer === next.composer && previous.scrollTabs === next.scrollTabs &&
      previous.historyHeight === next.historyHeight ? previous : next,
    );
  }, []);
  const measureContent = useCallback(({ nativeEvent }: LayoutChangeEvent) => {
    frame.current.height = nativeEvent.layout.height;
    if (Platform.OS === "android" && (focused || nativeHeader)) {
      // Remember the space we borrowed before the stack reports zero.
      if (!hideHeader && headerHeight) titleHeight.current = Math.max(0, headerHeight - top);
      setNeedsSpace(needsTitleSpace(frame.current.height, hideHeader, titleHeight.current));
    }
    update();
  }, [update, hideHeader, headerHeight, top, focused, nativeHeader]);
  const measureTabs = useCallback(({ nativeEvent }: LayoutChangeEvent) => {
    frame.current.tabs = nativeEvent.layout.height;
    update();
  }, [update]);
  // The controller already includes local y in its overlap calculation.
  const keyboardStyle = hideHeader ? { marginTop: top } : undefined;
  return {
    layout, measureContent, measureTabs, hideHeader, keyboardStyle,
    measureHeader: nativeHeader ? undefined : measureHeader,
  };
}
