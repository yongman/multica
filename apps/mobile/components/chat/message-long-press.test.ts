// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useChatSelectStore } from "@/data/chat-select-store";
import { useChatMessageLongPress } from "./message-long-press";

const menu = vi.hoisted(() => ({
  platform: { OS: "android" },
  show: vi.fn(),
  copy: vi.fn(),
}));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: (initial: unknown) => [initial, vi.fn()],
  useCallback: (callback: unknown) => callback,
}));
vi.mock("react-native", () => ({ Platform: menu.platform }));
vi.mock("expo-clipboard", () => ({ setStringAsync: menu.copy }));
vi.mock("expo-haptics", () => ({
  selectionAsync: async () => {},
  notificationAsync: async () => {},
  NotificationFeedbackType: { Success: 1 },
}));
vi.mock("@/lib/use-action-sheet", () => ({
  useActionSheet: () => ({ showActionSheetWithOptions: menu.show }),
}));
vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (key: string) => key }) }));

const content = "中文 **Markdown**\nHello, world!\n\n```js\n  const n = 1;\n```\n";
const openSelection = vi.fn();

function MessageFixture({ text }: { text: string }) {
  return useChatMessageLongPress({ id: "message", content: text }, openSelection);
}

function openMenu(text = content) {
  MessageFixture({ text }).onLongPress();
  const [{ options }, choose] = menu.show.mock.calls[0]!;
  return { options, choose };
}

describe("chat message long press", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    menu.platform.OS = "android";
    useChatSelectStore.getState().clear();
  });

  it("hands the complete source to Android selection independently of inline scroll dismissal", () => {
    const { options, choose } = openMenu();
    choose(options.indexOf("comments.select_text"));
    expect(openSelection).toHaveBeenCalledWith(content);
    expect(useChatSelectStore.getState().selectingId).toBeNull();
    expect(menu.copy).not.toHaveBeenCalled();
  });

  it("copies the whole message directly from the first menu", () => {
    const { options, choose } = openMenu();
    choose(options.indexOf("comments.copy"));
    expect(menu.copy).toHaveBeenCalledWith(content);
    expect(openSelection).not.toHaveBeenCalled();
  });

  it("omits text actions for an attachment-only message", () => {
    expect(openMenu("").options).toEqual(["common:actions.cancel"]);
  });

  it("selects inline on iOS", () => {
    menu.platform.OS = "ios";
    const { options, choose } = openMenu();
    choose(options.indexOf("comments.select_text"));
    expect(useChatSelectStore.getState().selectingId).toBe("message");
    expect(openSelection).not.toHaveBeenCalled();
  });
});
