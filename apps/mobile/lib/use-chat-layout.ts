import { useCallback, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { Platform, type LayoutChangeEvent, type View } from "react-native";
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
export function useChatLayout(headerHeight?: number, tabBarHeight?: number) {
  const navigation = useNavigation();
  const focused = useIsFocused();
  const { top, bottom = 0 } = useSafeAreaInsets();
  const nativeHeader = headerHeight !== undefined;
  const [needsSpace, setNeedsSpace] = useState(false);
  const hideHeader = needsSpace && (!nativeHeader || focused);
  const titleHeight = useRef(0);
  const frame = useRef({ height: Infinity, tabs: 0, keyboardVisible: false });
  const [layout, setLayout] = useState(() => chatLayout(Infinity));
  const update = useCallback(() => {
    const next = chatLayout(frame.current.height, frame.current.tabs);
    setLayout(previous =>
      previous.composer === next.composer && previous.scrollTabs === next.scrollTabs &&
      previous.historyHeight === next.historyHeight ? previous : next,
    );
  }, []);
  const contentRef = useRef<View>(null);
  const wasFocused = useRef(focused);
  const pendingMeasurement = useRef<{ hideHeader: boolean } | null>(null);
  const closedFrame = useRef<{ height: number; insets: number } | null>(null);
  const outerHeight = useRef<number | null>(null);
  const bottomSpace = tabBarHeight ?? bottom;
  const insets = (headerHeight || top) + bottomSpace;
  const measureHeader = useCallback(({ nativeEvent }: LayoutChangeEvent) => {
    const { height, y } = nativeEvent.layout;
    if (height <= 0) return;
    // The tab's header is a sibling in the same coordinate system.
    if (!nativeHeader && !hideHeader) titleHeight.current = Math.max(0, y - top);
    if (KeyboardController.isVisible()) {
      // The outer view includes keyboard padding. Its local y includes the
      // page title or top margin. Only stack screens reserve a bottom inset
      // outside this view while the tab bar is hidden.
      const stackHeight = hideHeader ? 0 : headerHeight ?? 0;
      outerHeight.current = height + y + stackHeight + (nativeHeader ? bottom : 0);
    } else if (!hideHeader) {
      closedFrame.current = { height, insets };
    }
  }, [hideHeader, nativeHeader, headerHeight, top, bottom, insets]);

  const applyHeight = useCallback((height: number) => {
    frame.current.height = height;
    if (Platform.OS === "android") {
      frame.current.keyboardVisible = KeyboardController.isVisible();
      if (!hideHeader && !frame.current.keyboardVisible && height > 0) closedFrame.current = { height, insets };
      if (focused || nativeHeader) {
        // Remember the space we borrowed before the stack reports zero.
        if (!hideHeader && headerHeight) titleHeight.current = Math.max(0, headerHeight - top);
        setNeedsSpace(needsTitleSpace(height, hideHeader, titleHeight.current));
      }
    }
    update();
  }, [update, hideHeader, headerHeight, top, insets, focused, nativeHeader]);
  const measureContent = useCallback(({ nativeEvent }: LayoutChangeEvent) => {
    pendingMeasurement.current = null;
    applyHeight(nativeEvent.layout.height);
  }, [applyHeight]);

  // Sample the latest insets on return. Header height itself changes when
  // the stack hides, so it must not restart the navigation effect.
  const restoreClosedFrame = useEffectEvent(() => {
    const closed = closedFrame.current;
    // IME-first entry has no closed sample. Use the measured outer bounds
    // directly because Android may already have resized the window.
    const title = headerHeight || top + titleHeight.current;
    let available = closed ? closed.height + closed.insets - insets : null;
    if (available === null && outerHeight.current !== null) {
      available = outerHeight.current - title - bottomSpace;
    }
    const reclaim = available !== null && available < minimumHeight;
    if (available !== null) frame.current.height = Math.max(0, available + (reclaim ? title - top : 0));
    frame.current.keyboardVisible = false;
    pendingMeasurement.current = { hideHeader: reclaim };
    update();
    setNeedsSpace(reclaim);
    return reclaim;
  });
  useLayoutEffect(() => {
    const returning = focused && !wasFocused.current;
    wasFocused.current = focused;
    if (returning && Platform.OS === "android") {
      const last = frame.current;
      if (last.keyboardVisible && !KeyboardController.isVisible()) {
        if (!restoreClosedFrame()) return;
      } else if (!nativeHeader) {
        setNeedsSpace(needsTitleSpace(last.height, hideHeader, titleHeight.current));
      }
    }
    if (!nativeHeader || !hideHeader) return;
    navigation.setOptions({ headerShown: false });
    return () => navigation.setOptions({ headerShown: true });
  }, [focused, hideHeader, nativeHeader, navigation]);

  // A split window or bottom bar can change while navigation freezes a
  // route. Read the inner height once the expected title state is mounted.
  useLayoutEffect(() => {
    const request = pendingMeasurement.current;
    if (!focused || request?.hideHeader !== hideHeader) return;
    let active = true;
    contentRef.current?.measure((_x, _y, _width, height) => {
      if (!active || request !== pendingMeasurement.current || height <= 0 || KeyboardController.isVisible()) return;
      pendingMeasurement.current = null;
      applyHeight(height);
    });
    return () => { active = false; };
  }, [focused, hideHeader, bottom, applyHeight]);
  const measureTabs = useCallback(({ nativeEvent }: LayoutChangeEvent) => {
    frame.current.tabs = nativeEvent.layout.height;
    update();
  }, [update]);
  // The controller already includes local y in its overlap calculation.
  const keyboardStyle = hideHeader ? { marginTop: top } : undefined;
  return {
    layout, contentRef, measureContent, measureTabs, hideHeader, keyboardStyle,
    measureHeader: Platform.OS === "android" ? measureHeader : undefined,
  };
}
