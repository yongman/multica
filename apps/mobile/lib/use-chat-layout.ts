import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { Platform, type LayoutChangeEvent } from "react-native";
import { useIsFocused, useNavigation } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { chatLayout } from "./chat-layout";

// Single-row editor, last Markdown line, gap, timing caption and notice.
const minimumHeight = 32 + 20 + 2 + 16 + 20;

/** Measure inside keyboard padding. Moving the tabs into history must not
 * change the measured frame or the height used to decide when they fit. */
export function useChatLayout(headerHeight?: number) {
  const navigation = useNavigation();
  const focused = useIsFocused();
  const { top } = useSafeAreaInsets();
  const nativeHeader = headerHeight !== undefined;
  const [hideHeader, setHideHeader] = useState(false);
  const titleHeight = useRef(0);
  const measureHeader = useCallback(({ nativeEvent }: LayoutChangeEvent) => {
    // The tab's header is a sibling in the same coordinate system.
    if (!hideHeader) titleHeight.current = Math.max(0, nativeEvent.layout.y - top);
  }, [hideHeader, top]);
  useLayoutEffect(() => {
    if (!nativeHeader || !hideHeader || !focused) return;
    navigation.setOptions({ headerShown: false });
    return () => navigation.setOptions({ headerShown: true });
  }, [hideHeader, nativeHeader, focused, navigation]);

  const frame = useRef({ height: Infinity, tabs: 0 });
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
    if (Platform.OS === "android" && focused) {
      // Remember the space we borrowed before the stack reports zero.
      // Restore only when the transcript will still fit with the title back.
      if (!hideHeader && headerHeight) titleHeight.current = Math.max(0, headerHeight - top);
      const restoreHeight = minimumHeight + titleHeight.current + 2;
      setHideHeader(frame.current.height < (hideHeader ? restoreHeight : minimumHeight));
    }
    update();
  }, [update, hideHeader, headerHeight, top, focused]);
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
