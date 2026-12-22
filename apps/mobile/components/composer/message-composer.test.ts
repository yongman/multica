// @vitest-environment node
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { router } from "expo-router";
import { MessageComposer } from "./message-composer";
import { invalidateSessionEpoch } from "@/data/session-epoch";
import { useMentionDraftStore } from "@/data/stores/mention-draft-store";
import { useChatDraftsStore } from "@/data/stores/chat-drafts-store";

const hooks = vi.hoisted(() => ({
  setters: [] as ReturnType<typeof vi.fn>[],
  cleanups: [] as (() => void)[],
  focusEffects: [] as (() => void | (() => void))[],
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useCallback: (fn: unknown) => fn,
  useEffect: (effect: () => void | (() => void)) => {
    const cleanup = effect();
    if (cleanup) hooks.cleanups.push(cleanup);
  },
  useRef: (initial: unknown) => ({ current: initial }),
  useState: (initial: unknown) => {
    const n = hooks.setters.length;
    const set = vi.fn();
    hooks.setters.push(set);
    return [n === 0 ? true : initial, set];
  },
}));
vi.mock("react-native", () => ({
  Alert: {}, Keyboard: { dismiss: vi.fn() }, Pressable: "Pressable", TextInput: "TextInput", View: "View",
}));
vi.mock("react-native-keyboard-controller", () => ({ KeyboardStickyView: "KeyboardStickyView" }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@expo/vector-icons", () => ({ Ionicons: "Ionicons" }));
vi.mock("expo-router", () => ({
  router: { push: vi.fn() },
  useFocusEffect: (effect: () => void | (() => void)) => hooks.focusEffects.push(effect),
}));
vi.mock("expo-haptics", () => ({
  impactAsync: async () => {},
  selectionAsync: async () => {},
  ImpactFeedbackStyle: { Light: "light" },
}));
vi.mock("expo-image-picker", () => ({}));
vi.mock("expo-document-picker", () => ({}));
vi.mock("@/data/api", () => ({ api: {}, MAX_FILE_SIZE: 1000 }));
vi.mock("@/components/ui/text", () => ({ Text: "Text" }));
vi.mock("@/components/ui/icon-button", () => ({ IconButton: "IconButton" }));
vi.mock("@/components/issue/composer-attachment-row", () => ({ ComposerAttachmentRow: "ComposerAttachmentRow" }));
vi.mock("@/lib/use-color-scheme", () => ({ useColorScheme: () => ({ colorScheme: "light" }) }));
vi.mock("@/lib/theme", () => ({ THEME: { light: { mutedForeground: "gray", primaryForeground: "white" } } }));
vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (key: string) => key }) }));
vi.mock("@/data/stores/mention-draft-store", async (original) => {
  const { useMentionDraftStore: store, mentionsFor } = await original<typeof import("@/data/stores/mention-draft-store")>();
  return { mentionsFor, useMentionDraftStore: Object.assign((select: (s: ReturnType<typeof store.getState>) => unknown) => select(store.getState()), store) };
});

function findElement<P>(node: ReactNode, matches: (element: ReactElement<P>) => boolean): ReactElement<P> | undefined {
  if (!node || typeof node !== "object" || !("props" in node)) return;
  const element = node as ReactElement<P & { children?: ReactNode }>;
  if (matches(element)) return element;
  for (const child of [element.props.children].flat()) {
    const found = findElement(child, matches);
    if (found) return found;
  }
}

function findButton(node: ReactNode, label: string) {
  return findElement<{ accessibilityLabel?: string; onPress: () => void }>(
    node, (element) => element.props.accessibilityLabel === label,
  )!;
}

function renderComposer(disabled = false) {
  const onClearReplyTarget = vi.fn();
  const tree = MessageComposer({
    onSubmit: async () => {},
    mentionPickerPath: "/select-workspace",
    manageKeyboard: false,
    disabled,
    onClearReplyTarget,
  });
  const input = findElement<{
    ref: { current: unknown };
    onBlur: () => void;
  }>(tree, (element) => element.type === "TextInput")!;
  const nativeInput = {
    focus: vi.fn(),
    blur: vi.fn(),
    isFocused: vi.fn(() => false),
  };
  input.props.ref.current = nativeInput;
  return { tree, input, nativeInput, onClearReplyTarget };
}

beforeEach(() => {
  hooks.setters = [];
  hooks.cleanups = [];
  hooks.focusEffects = [];
  vi.clearAllMocks();
  useMentionDraftStore.getState().clear();
  useChatDraftsStore.setState({ drafts: {} });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps an empty composer expanded and resumes focus after each mention picker return", () => {
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (fn: () => void) => setTimeout(fn, 16));
  vi.stubGlobal("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
  const { tree, input, nativeInput, onClearReplyTarget } = renderComposer();
  const focusEffect = hooks.focusEffects[0];
  focusEffect();
  vi.advanceTimersByTime(16);
  expect(nativeInput.focus).not.toHaveBeenCalled();

  for (let count = 1; count <= 3; count++) {
    input.props.onBlur();
    findButton(tree, "composer.mention").props.onPress();
    vi.advanceTimersByTime(80);
    expect(hooks.setters[0]).not.toHaveBeenCalledWith(false);
    expect(onClearReplyTarget).not.toHaveBeenCalled();
    expect(router.push).toHaveBeenCalledTimes(count);
    expect(nativeInput.blur).toHaveBeenCalledTimes(count);
    expect(nativeInput.focus).toHaveBeenCalledTimes(count - 1);

    focusEffect();
    vi.advanceTimersByTime(16);
    expect(nativeInput.focus).toHaveBeenCalledTimes(count);
  }

  // Once the picker has returned, normal empty-input blur still collapses.
  input.props.onBlur();
  vi.advanceTimersByTime(80);
  expect(hooks.setters[0]).toHaveBeenCalledWith(false);
});

it("cancels pending focus if the composer leaves before the next frame", () => {
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (fn: () => void) => setTimeout(fn, 16));
  vi.stubGlobal("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
  const { tree, nativeInput } = renderComposer();
  findButton(tree, "composer.mention").props.onPress();
  const cleanup = hooks.focusEffects[0]();
  cleanup?.();
  vi.advanceTimersByTime(16);
  expect(nativeInput.focus).not.toHaveBeenCalled();
});

it("does not focus a disabled composer on picker return", () => {
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (fn: () => void) => setTimeout(fn, 16));
  const { tree, nativeInput } = renderComposer(true);
  findButton(tree, "composer.mention").props.onPress();
  hooks.focusEffects[0]();
  vi.advanceTimersByTime(16);
  expect(nativeInput.focus).not.toHaveBeenCalled();
});

// Invoke the real composer's submit callback; native drawing and hooks are
// substituted. The real draft/mention stores verify its async side effects.
it.each([false, true])("restores a failed draft only in its originating session (switched=%s)", async (switched) => {
  const mention = { type: "member" as const, id: "private-member", name: "Synthetic" };
  useMentionDraftStore.getState().toggle(mention);
  useChatDraftsStore.getState().setDraft("session", "private draft");
  let reject!: (error: Error) => void;
  const request = new Promise<void>((_resolve, no) => { reject = no; });
  const tree = MessageComposer({
    value: "private draft",
    onChangeText: (text) => useChatDraftsStore.getState().setDraft("session", text),
    onSubmit: () => request,
    mentionPickerPath: "/select-workspace",
    manageKeyboard: false,
  });
  findButton(tree, "composer.send").props.onPress();
  expect(useMentionDraftStore.getState().mentions).toEqual([]);
  if (switched) {
    invalidateSessionEpoch();
    useChatDraftsStore.setState({ drafts: {} });
    useMentionDraftStore.getState().clear();
  }
  reject(new Error("Send failed"));
  await new Promise((done) => setTimeout(done, 0));
  expect(useChatDraftsStore.getState().drafts).toEqual(switched ? {} : { session: "private draft" });
  expect(useMentionDraftStore.getState().mentions).toEqual(switched ? [] : [mention]);
});

it.each([
  { edits: [], expected: "original" },
  { edits: ["new draft"], expected: "new draft" },
  { edits: ["new draft", ""], expected: undefined },
])("respects edits $edits after leaving and reopening a project during send", async ({ edits, expected }) => {
  const scope = "project:workspace:owner:project:lead:session";
  const store = useChatDraftsStore.getState();
  store.setDraft(scope, "original");
  let reject!: (error: Error) => void;
  const request = new Promise<void>((_, fail) => { reject = fail; });
  const render = () => MessageComposer({
    value: useChatDraftsStore.getState().drafts[scope] ?? "",
    onChangeText: (text) => store.setDraft(scope, text),
    onSubmit: () => request,
    mentionScope: scope,
    mentionPickerPath: "/select-workspace",
    manageKeyboard: false,
  });
  findButton(render(), "composer.send").props.onPress();
  expect(useChatDraftsStore.getState().drafts[scope]).toBeUndefined();
  hooks.cleanups.splice(0).forEach((cleanup) => cleanup());
  hooks.setters = [];
  const input = findElement<{ onChangeText: (text: string) => void }>(
    render(), (element) => element.type === "TextInput",
  )!;
  edits.forEach((text) => input.props.onChangeText(text));
  reject(new Error("Lost response"));
  await request.catch(() => {});
  expect(useChatDraftsStore.getState().drafts[scope]).toBe(expected);
});
