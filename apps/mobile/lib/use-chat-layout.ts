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
  initialWindow?: number;
};

type WindowBounds = {
  height: number;
  edge?: KeyboardEdge;
};

type Recovery = {
  closedEvent: ReturnType<typeof KeyboardController.state>;
  windowHeight: number;
  open?: { edge: KeyboardEdge; inner: number };
  request?: { hideHeader: boolean };
} & (
  | { source: "initial" | "window" }
  | { source: "measurement"; height: number }
);

// Use the same window as KeyboardAvoidingView. A divider move changes the
// IME edge even if the keyboard height and the screen's local origin stay put.
function windowHeightAtEdge(edge: KeyboardEdge, inner: number, windowHeight: number) {
  // With the IME below the inset both layouts can fill the outer view.
  if (edge.ime <= edge.inset || inner <= 0) return;
  const padding = edge.outer - inner;
  if (Math.abs(padding) < 1) {
    // An IME-first frame can already be resized. Only a distinct window
    // sample can disambiguate it from a title or keyboard-only change.
    if (edge.initialWindow !== undefined && Math.abs(windowHeight - edge.initialWindow) < 1) return;
    if (Math.abs(windowHeight - edge.ime - edge.bottom) < 1) return windowHeight;
    return;
  }
  if (Math.abs(padding - (edge.ime - edge.inset)) < 1) return edge.bottom + edge.inset;
}

function refreshOpenBounds(bounds: WindowBounds, inner: number, windowHeight: number) {
  const edge = bounds.edge;
  if (!edge || !KeyboardController.isVisible()) return;
  edge.ime = KeyboardController.state().height;
  const height = windowHeightAtEdge(edge, inner, windowHeight);
  if (height === undefined) return;
  bounds.height = height;
  // Once a different window is confirmed, returning to the initial height
  // is a real divider move, regardless of which layout arrived first.
  if (edge.initialWindow !== undefined && Math.abs(windowHeight - edge.initialWindow) >= 1) {
    edge.initialWindow = undefined;
  }
}

/** Measure inside keyboard padding. Moving the tabs into history must not
 * change the measured frame or the height used to decide when they fit. */
export function useChatLayout(owner: string, headerHeight?: number, tabBarHeight?: number) {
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
  const recovery = useRef<Recovery | null>(null);
  // Store the latest local bounds in one coordinate system. A split can
  // resize while the IME is open, invalidating an earlier closed sample.
  const bounds = useRef<WindowBounds | null>(null);
  const bottomSpace = tabBarHeight ?? bottom;
  const measureHeader = useCallback(({ nativeEvent }: LayoutChangeEvent) => {
    const { height, y } = nativeEvent.layout;
    if (height <= 0) return;
    recovery.current = null;
    // The tab's header is a sibling in the same coordinate system.
    if (!nativeHeader && !hideHeader) titleHeight.current = Math.max(0, y - top);
    // Local y includes the in-page title or safe margin. Account only for
    // chrome outside the view. The outer bounds already include IME padding
    // and Android may have resized the view to the keyboard edge.
    const visible = KeyboardController.isVisible();
    const outerBottom = height + y + (hideHeader ? 0 : headerHeight ?? 0);
    const inset = !nativeHeader && visible ? 0 : bottomSpace;
    const nextHeight = outerBottom + inset;
    if (!visible) {
      bounds.current = { height: nextHeight };
      return;
    }
    // Retain the first open rectangle too. The controller event can arrive
    // before, between or after the view layouts for the first divider move.
    const previous = bounds.current;
    const initialWindow = previous ? previous.edge?.initialWindow : windowHeight;
    const ime = KeyboardController.state().height;
    const edge = { outer: height, inset, bottom: outerBottom, ime, initialWindow };
    const atPreviousEdge = previous && initialWindow === undefined && ime > inset &&
      Math.abs(previous.height - ime - outerBottom) < 1;
    bounds.current = { height: atPreviousEdge ? previous.height : nextHeight, edge };
    refreshOpenBounds(bounds.current, frame.current.height, windowHeight);
  }, [hideHeader, nativeHeader, headerHeight, top, bottomSpace, windowHeight]);

  const applyHeight = useCallback((height: number) => {
    frame.current.height = height;
    if (Platform.OS === "android") {
      frame.current.keyboardVisible = KeyboardController.isVisible();
      const current = bounds.current;
      if (current) refreshOpenBounds(current, height, windowHeight);
      if (!hideHeader && !frame.current.keyboardVisible && height > 0) {
        const title = headerHeight || top + titleHeight.current;
        bounds.current = { height: height + title + bottomSpace };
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
    recovery.current = null;
    applyHeight(nativeEvent.layout.height);
  }, [applyHeight]);

  // Sample the latest insets on return. Header height itself changes when
  // the stack hides, so it must not restart the navigation effect.
  const applyClosedFrame = useEffectEvent((height: number | undefined) => {
    const title = headerHeight || top + titleHeight.current;
    const available = height === undefined ? null : height - title - bottomSpace;
    const reclaim = available !== null && available < minimumHeight;
    if (height !== undefined) bounds.current = { height };
    if (available !== null) frame.current.height = Math.max(0, available + (reclaim ? title - top : 0));
    frame.current.keyboardVisible = false;
    update();
    setNeedsSpace(reclaim);
    return reclaim;
  });
  const beginRecovery = useEffectEvent((hidden: boolean, open?: Recovery["open"]) => {
    recovery.current = {
      source: "initial", windowHeight, closedEvent: KeyboardController.state(), open,
      request: { hideHeader: hidden },
    };
  });
  const restoreClosedFrame = useEffectEvent(() => {
    const current = bounds.current;
    const edge = current?.edge;
    const inner = frame.current.height;
    const measured = edge && windowHeightAtEdge(edge, inner, windowHeight);
    const reclaim = applyClosedFrame(measured ?? current?.height);
    beginRecovery(reclaim, edge && measured === undefined ? { edge, inner } : undefined);
    return reclaim;
  });
  useLayoutEffect(() => () => {
    bounds.current = null;
    recovery.current = null;
  }, [navigation]);

  // The session picker can replace the editor without unmounting the route.
  const previousOwner = useRef(owner);
  useLayoutEffect(() => {
    if (previousOwner.current === owner) return;
    previousOwner.current = owner;
    bounds.current = null;
    if (recovery.current && focused && !KeyboardController.isVisible()) beginRecovery(hideHeader);
    else recovery.current = null;
  }, [owner, focused, hideHeader]);

  // Equal IME and window deltas can leave both rectangles unchanged. Pair
  // them again on window delivery and on blur, while the IME is still open.
  useLayoutEffect(() => {
    if (bounds.current) refreshOpenBounds(bounds.current, frame.current.height, windowHeight);
  }, [focused, windowHeight]);

  useLayoutEffect(() => {
    const returning = focused && !wasFocused.current;
    wasFocused.current = focused;
    if (returning && Platform.OS === "android") {
      const last = frame.current;
      if (last.keyboardVisible && !KeyboardController.isVisible()) {
        if (!restoreClosedFrame()) return;
      } else {
        // A previous visit may have ended before the native read completed.
        // Give this visit its own request without reusing the old geometry.
        if (recovery.current?.request && !KeyboardController.isVisible()) {
          beginRecovery(hideHeader);
        }
        if (!nativeHeader) setNeedsSpace(needsTitleSpace(last.height, hideHeader, titleHeight.current));
      }
    }
    if (!nativeHeader || !hideHeader) return;
    navigation.setOptions({ headerShown: false });
    return () => navigation.setOptions({ headerShown: true });
  }, [focused, hideHeader, nativeHeader, navigation]);

  // A split window or bottom bar can change while navigation freezes a
  // route. Read the inner height once the expected title state is mounted.
  useLayoutEffect(() => {
    const visit = recovery.current;
    if (!visit) return;
    if (!focused) {
      if (visit.request) visit.open = undefined;
      else recovery.current = null;
      return;
    }
    // The controller replaces its last event on every show and hide, even
    // if the keyboard reopened and closed between two renders.
    if (visit.closedEvent !== KeyboardController.state()) {
      recovery.current = null;
      return;
    }
    const title = headerHeight || top + titleHeight.current;
    const chrome = (hideHeader ? top : title) + bottomSpace;
    if (windowHeight > 0 && windowHeight !== visit.windowHeight) {
      // A replacement read belongs to one split. The keyboard edge belongs
      // to this visit and can still confirm a later expansion or reversal.
      const { open, closedEvent } = visit;
      const matched = open && windowHeightAtEdge(open.edge, open.inner, windowHeight);
      const required = visit.source === "measurement" ? visit.height : frame.current.height + chrome;
      // The provisional frame may already have borrowed the title's space.
      // Check the retained inner view against the normal title and insets too.
      const available = windowHeight - title - bottomSpace;
      const tooSmall = windowHeight < required || available < Math.max(minimumHeight, open?.inner ?? 0);
      if (matched !== undefined || visit.source === "window" || tooSmall) {
        const reclaim = applyClosedFrame(matched ?? windowHeight);
        recovery.current = {
          source: "window", windowHeight, closedEvent, open,
          request: matched === undefined ? { hideHeader: reclaim } : undefined,
        };
      }
    }
    const request = recovery.current?.request;
    if (!request || request.hideHeader !== hideHeader) return;
    let active = true;
    contentRef.current?.measure((_x, _y, _width, height) => {
      if (!active || request !== recovery.current?.request || height <= 0 ||
          visit.closedEvent !== KeyboardController.state() || KeyboardController.isVisible()) return;
      recovery.current = {
        source: "measurement", windowHeight, closedEvent: visit.closedEvent,
        height: height + chrome,
      };
      applyHeight(height);
    });
    return () => { active = false; };
  }, [owner, focused, hideHeader, top, headerHeight, bottomSpace, applyHeight, windowHeight]);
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
