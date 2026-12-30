import { useCallback, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { Platform, type LayoutChangeEvent, type View } from "react-native";
import { KeyboardController, useWindowDimensions } from "react-native-keyboard-controller";
import { useIsFocused, useNavigation } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { chatLayout } from "./chat-layout";

// Single-row editor, last Markdown line, gap, timing caption and notice.
const minimumHeight = 32 + 20 + 2 + 16 + 20;

function needsTitleSpace(height: number, hidden: boolean, titleHeight: number) {
  // Restore only when the transcript still fits with the title back.
  return height < minimumHeight + (hidden ? titleHeight + 2 : 0);
}

type KeyboardEdge = {
  outer: number;
  inset: number;
  bottom: number;
  ime: number;
};

type WindowBounds = {
  height: number;
  initialWithIme: boolean;
  edge?: KeyboardEdge;
};

// Use the same window as KeyboardAvoidingView. A divider move changes the
// IME edge even if the keyboard height and the screen's local origin stay put.
function windowHeightAtEdge(edge: KeyboardEdge, inner: number, windowHeight: number) {
  // With the IME below the inset both layouts can fill the outer view.
  if (edge.ime <= edge.inset || inner <= 0) return;
  const padding = edge.outer - inner;
  if (Math.abs(padding) < 1 && Math.abs(windowHeight - edge.ime - edge.bottom) < 1) return windowHeight;
  if (Math.abs(padding - (edge.ime - edge.inset)) < 1) return edge.bottom + edge.inset;
}

/** Measure inside keyboard padding. Moving the tabs into history must not
 * change the measured frame or the height used to decide when they fit. */
export function useChatLayout(headerHeight?: number, tabBarHeight?: number) {
  const navigation = useNavigation();
  const focused = useIsFocused();
  const { top, bottom = 0 } = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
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
    const previous = bounds.current;
    const ime = visible ? KeyboardController.state().height : 0;
    if (previous && !previous.initialWithIme && ime > inset) {
      // Fabric can omit an unchanged child. Keep the outer sample even if
      // the new window dimensions or child layout have yet to arrive.
      const edge = { outer: height, inset, bottom: outerBottom, ime };
      const atPreviousEdge = Math.abs(previous.height - ime - outerBottom) < 1;
      bounds.current = {
        height: windowHeightAtEdge(edge, frame.current.height, windowHeight) ??
          (atPreviousEdge ? previous.height : nextHeight),
        initialWithIme: false,
        edge,
      };
      return;
    }
    // An IME-first mount has no baseline until a closed frame or a distinct
    // split arrives. Title changes alone leave the window height unchanged.
    const initialWithIme = visible && (!previous ||
      (previous.initialWithIme && Math.abs(previous.height - nextHeight) < 1));
    bounds.current = { height: nextHeight, initialWithIme };
  }, [hideHeader, nativeHeader, headerHeight, top, bottomSpace, windowHeight]);

  const applyHeight = useCallback((height: number) => {
    frame.current.height = height;
    if (Platform.OS === "android") {
      frame.current.keyboardVisible = KeyboardController.isVisible();
      const current = bounds.current;
      if (current?.edge && frame.current.keyboardVisible) {
        current.edge.ime = KeyboardController.state().height;
        current.height = windowHeightAtEdge(current.edge, height, windowHeight) ?? current.height;
      }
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
  }, [update, hideHeader, headerHeight, top, bottomSpace, focused, nativeHeader, windowHeight]);
  const measureContent = useCallback(({ nativeEvent }: LayoutChangeEvent) => {
    pendingMeasurement.current = null;
    applyHeight(nativeEvent.layout.height);
  }, [applyHeight]);

  // Sample the latest insets on return. Header height itself changes when
  // the stack hides, so it must not restart the navigation effect.
  const restoreClosedFrame = useEffectEvent(() => {
    const title = headerHeight || top + titleHeight.current;
    // The controller's window event may have followed both layout events.
    // Check the last open rectangle before replacing it with closed geometry.
    const current = bounds.current;
    if (current?.edge) {
      current.height = windowHeightAtEdge(current.edge, frame.current.height, windowHeight) ?? current.height;
      current.edge = undefined;
    }
    const available = current ? current.height - title - bottomSpace : null;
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
