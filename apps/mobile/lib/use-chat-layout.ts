import { useCallback, useRef, useState } from "react";
import type { LayoutChangeEvent } from "react-native";
import { chatLayout } from "./chat-layout";

/** Measure inside keyboard padding. Moving the tabs into history must not
 * change the measured frame or the height used to decide when they fit. */
export function useChatLayout() {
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
    update();
  }, [update]);
  const measureTabs = useCallback(({ nativeEvent }: LayoutChangeEvent) => {
    frame.current.tabs = nativeEvent.layout.height;
    update();
  }, [update]);
  return { layout, measureContent, measureTabs };
}
