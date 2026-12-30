import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { Platform, type LayoutChangeEvent } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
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
  const frame = useRef({ height: Infinity, tabs: 0, keyboardVisible: false });
  const wasFocused = useRef(focused);
  const measureHeader = useCallback(({ nativeEvent }: LayoutChangeEvent) => {
    // The tab's header is a sibling in the same coordinate system.
    if (!hideHeader) titleHeight.current = Math.max(0, nativeEvent.layout.y - top);
  }, [hideHeader, top]);
  useLayoutEffect(() => {
    const returning = focused && !wasFocused.current;
    wasFocused.current = focused;
    if (returning && Platform.OS === "android") {
      // IME close can reach a retained screen before its new layout.
      // Reject the obsolete frame before asking the stack to hide again.
      const last = frame.current;
      if (last.keyboardVisible && !KeyboardController.isVisible()) {
        setNeedsSpace(false);
        return;
      }
      if (!nativeHeader) setNeedsSpace(needsTitleSpace(last.height, hideHeader, titleHeight.current));
    }
    if (!nativeHeader || !hideHeader) return;
    navigation.setOptions({ headerShown: false });
    return () => navigation.setOptions({ headerShown: true });
  }, [focused, hideHeader, nativeHeader, navigation]);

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
    if (Platform.OS === "android") frame.current.keyboardVisible = KeyboardController.isVisible();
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
