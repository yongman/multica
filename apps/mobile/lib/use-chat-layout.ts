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

type WindowBounds = {
  height: number;
  initialWithIme: boolean;
  split?: { height: number; inner: number };
};

// At the old IME edge, adjustResize leaves the inner view filling the outer
// one. A shorter split still has keyboard padding. Fabric may omit onLayout
// when the split and IME shrink equally, so also resolve before reusing bounds.
function resolveBounds(bounds: WindowBounds | null, inner: number) {
  if (!bounds?.split) return bounds;
  const padded = inner > 0 && Math.abs(bounds.split.inner - inner) < 1;
  return { height: padded ? bounds.split.height : bounds.height, initialWithIme: false };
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
  // Store the latest local bounds in one coordinate system. A split can
  // resize while the IME is open, invalidating an earlier closed sample.
  const bounds = useRef<WindowBounds | null>(null);
  const bottomSpace = tabBarHeight ?? bottom;
  const measureHeader = useCallback(({ nativeEvent }: LayoutChangeEvent) => {
    const { height, y } = nativeEvent.layout;
    if (height <= 0) return;
    // The tab's header is a sibling in the same coordinate system.
    if (!nativeHeader && !hideHeader) titleHeight.current = Math.max(0, y - top);
    // Local y includes the in-page title or safe margin. Account only for
    // chrome outside the view. The outer bounds already include IME padding
    // and Android may have resized the view to the keyboard edge.
    const visible = KeyboardController.isVisible();
    const outerBottom = height + y + (hideHeader ? 0 : headerHeight ?? 0);
    const inset = !nativeHeader && visible ? 0 : bottomSpace;
    const nextHeight = outerBottom + inset;
    const previous = resolveBounds(bounds.current, frame.current.height);
    const ime = visible ? KeyboardController.state().height : 0;
    if (previous && !previous.initialWithIme && ime > inset &&
        Math.abs(previous.height - ime - outerBottom) < 1) {
      const padding = ime - inset;
      bounds.current = { ...previous, split: { height: nextHeight, inner: height - padding } };
      return;
    }
    // An IME-first mount has no baseline until a closed frame or a distinct
    // split arrives. Title changes alone leave the window height unchanged.
    const initialWithIme = visible && (!previous ||
      (previous.initialWithIme && Math.abs(previous.height - nextHeight) < 1));
    bounds.current = { height: nextHeight, initialWithIme };
  }, [hideHeader, nativeHeader, headerHeight, top, bottomSpace]);

  const applyHeight = useCallback((height: number) => {
    frame.current.height = height;
    if (Platform.OS === "android") {
      frame.current.keyboardVisible = KeyboardController.isVisible();
      if (height > 0 && frame.current.keyboardVisible) bounds.current = resolveBounds(bounds.current, height);
      if (!hideHeader && !frame.current.keyboardVisible && height > 0) {
        const title = headerHeight || top + titleHeight.current;
        bounds.current = { height: height + title + bottomSpace, initialWithIme: false };
      }
      if (focused || nativeHeader) {
        // Remember the space we borrowed before the stack reports zero.
        if (!hideHeader && headerHeight) titleHeight.current = Math.max(0, headerHeight - top);
        setNeedsSpace(needsTitleSpace(height, hideHeader, titleHeight.current));
      }
    }
    update();
  }, [update, hideHeader, headerHeight, top, bottomSpace, focused, nativeHeader]);
  const measureContent = useCallback(({ nativeEvent }: LayoutChangeEvent) => {
    pendingMeasurement.current = null;
    applyHeight(nativeEvent.layout.height);
  }, [applyHeight]);

  // Sample the latest insets on return. Header height itself changes when
  // the stack hides, so it must not restart the navigation effect.
  const restoreClosedFrame = useEffectEvent(() => {
    const title = headerHeight || top + titleHeight.current;
    bounds.current = resolveBounds(bounds.current, frame.current.height);
    const available = bounds.current ? bounds.current.height - title - bottomSpace : null;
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
