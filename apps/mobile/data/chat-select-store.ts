/**
 * Inline selection on iOS drops the selected bubble's long-press wrapper
 * so UIKit can handle the next long press. Tapping outside, scrolling or
 * leaving the chat clears the selected ID. Android keeps the text in a
 * separate modal owned by the active chat list.
 */
import { create } from "zustand";

interface State {
  selectingId: string | null;
  setSelecting: (messageId: string) => void;
  clear: () => void;
}

export const useChatSelectStore = create<State>((set) => ({
  selectingId: null,
  setSelecting: (messageId) => set({ selectingId: messageId }),
  clear: () => set({ selectingId: null }),
}));
