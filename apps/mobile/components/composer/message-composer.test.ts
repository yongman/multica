// @vitest-environment node
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { router } from "expo-router";
import { Alert } from "react-native";
import { api } from "@/data/api";
import { MessageComposer } from "./message-composer";
import { ChatComposer } from "@/components/chat/chat-composer";
import { ComposerAttachmentRow, type ComposerAttachmentItem } from "@/components/issue/composer-attachment-row";
import { sendProjectMessage } from "@/data/queries/chat";
import { invalidateSessionEpoch } from "@/data/session-epoch";
import { useMentionDraftStore } from "@/data/stores/mention-draft-store";
import { useChatDraftsStore } from "@/data/stores/chat-drafts-store";
import { chatLayout } from "@/lib/chat-layout";
import { projectChatScope } from "@/lib/project-chat";

vi.hoisted(() => {
  process.env.EXPO_PUBLIC_API_URL = "https://api.example.test";
});

const hooks = vi.hoisted(() => ({
  localAttachments: [] as ComposerAttachmentItem[],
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
    if (Array.isArray(initial)) {
      return [hooks.localAttachments, (update: React.SetStateAction<ComposerAttachmentItem[]>) => {
        hooks.localAttachments = typeof update === "function" ? update(hooks.localAttachments) : update;
      }];
    }
    return [n === 0 ? true : initial, set];
  },
}));
vi.mock("react-native", () => ({
  Platform: { OS: "android" }, Networking: { clearCookies: (done: () => void) => done() },
  Alert: { alert: vi.fn() }, Keyboard: { dismiss: vi.fn() }, Pressable: "Pressable", TextInput: "TextInput", View: "View",
}));
vi.mock("react-native-reanimated", () => ({}));
vi.mock("@/data/workspace-store", () => ({ getCurrentSlug: () => "test", useWorkspaceStore: () => "test" }));
vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "0.1.1" } } }));
vi.mock("expo-secure-store", () => ({ getItemAsync: async () => null }));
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
vi.mock("expo-image-picker", () => ({
  MediaTypeOptions: { Images: "Images" },
  launchImageLibraryAsync: async () => ({
    canceled: false, assets: [{ uri: "file:///photo", fileName: "photo[1].png", mimeType: "image/png" }],
  }),
}));
vi.mock("expo-document-picker", () => ({
  getDocumentAsync: async () => ({ canceled: false, assets: [{ uri: "file:///test", name: "test.txt" }] }),
}));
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
vi.mock("@/data/stores/chat-drafts-store", async (original) => {
  const { useChatDraftsStore: store } = await original<typeof import("@/data/stores/chat-drafts-store")>();
  return { useChatDraftsStore: Object.assign((select: (s: ReturnType<typeof store.getState>) => unknown) => select(store.getState()), store) };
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
  return findElement<{ accessibilityLabel?: string; className?: string; onPress: () => void | Promise<void> }>(
    node, (element) => element.props.accessibilityLabel === label,
  )!;
}

function renderComposer(disabled = false, replyTarget?: { actorName: string; preview: string }) {
  const onClearReplyTarget = vi.fn();
  const tree = MessageComposer({
    onSubmit: async () => {},
    mentionPickerPath: "/select-workspace",
    manageKeyboard: false,
    disabled,
    replyTarget,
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
  hooks.localAttachments = [];
  hooks.setters = [];
  hooks.cleanups = [];
  hooks.focusEffects = [];
  vi.clearAllMocks();
  useMentionDraftStore.setState(useMentionDraftStore.getInitialState());
  useChatDraftsStore.setState(useChatDraftsStore.getInitialState());
});

afterEach(() => {
  api.setToken(null);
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

it("ignores the previous input's blur while a reopened composer waits for focus", () => {
  vi.useFakeTimers();
  const { input, nativeInput } = renderComposer();
  input.props.onBlur();
  input.props.ref.current = { ...nativeInput };
  vi.advanceTimersByTime(80);
  expect(hooks.setters[0]).not.toHaveBeenCalledWith(false);
  input.props.onBlur();
  vi.advanceTimersByTime(80);
  expect(hooks.setters[0]).toHaveBeenCalledWith(false);
});

it("keeps the selected reply expanded on blur before typing", () => {
  vi.useFakeTimers();
  const { input, onClearReplyTarget } = renderComposer(false, { actorName: "Author", preview: "Comment" });
  input.props.onBlur();
  vi.advanceTimersByTime(80);
  expect(hooks.setters[0]).not.toHaveBeenCalledWith(false);
  expect(onClearReplyTarget).not.toHaveBeenCalled();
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

const binding = {
  workspaceId: "workspace", userId: "owner", role: "member" as const,
  projectId: "project", agentId: "lead", sessionId: "session",
};
const scope = projectChatScope(binding);
const issue = { type: "issue" as const, id: "issue", name: "TEST-1" };

function unmount() {
  hooks.cleanups.splice(0).forEach((cleanup) => cleanup());
  hooks.setters = [];
}

function renderChat(
  onSend: Parameters<typeof ChatComposer>[0]["onSend"],
  task?: Parameters<typeof sendProjectMessage>[2],
  draftScope: string | null = scope,
  layout?: Parameters<typeof ChatComposer>[0]["layout"],
) {
  hooks.setters = [];
  const chat = ChatComposer({
    layout,
    mentionScope: draftScope ?? undefined,
    value: useChatDraftsStore.getState().drafts[draftScope ?? "direct"] ?? "",
    onChangeText: (text) => useChatDraftsStore.getState().setDraft(draftScope ?? "direct", text),
    sending: !!task?.task_id,
    allowSendWhileSending: task?.supports_queue,
    canSupplement: task?.can_supplement,
    onStop: vi.fn(),
    onSend,
  });
  const tree = MessageComposer(chat.props);
  const row = findElement<Parameters<typeof ComposerAttachmentRow>[0]>(
    tree, (element) => element.type === ComposerAttachmentRow,
  );
  return { tree, chips: row?.props };
}

it.each(["text", "attachment", "mention", "explicit queue"])(
  "replays the complete %s POST from the reopened composer after a lost receipt",
  async (variant) => {
    vi.stubGlobal("expo", { uuidv4: () => crypto.randomUUID() });
    vi.stubGlobal("requestAnimationFrame", vi.fn());
    const posts: string[] = [];
    const receipt = { task_id: "accepted", message_id: "message" };
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.endsWith("/upload-file")) {
        return Response.json({ id: "file", filename: "test.txt", url: "mc://file/file" });
      }
      expect(url).toBe("https://api.example.test/api/chat/sessions/session/messages");
      posts.push(String(init.body));
      if (posts.length === 1) throw new TypeError("Lost receipt");
      return Response.json(receipt, { status: 201 });
    });
    let task: Parameters<typeof sendProjectMessage>[2] = variant === "explicit queue"
      ? { task_id: "active", supports_queue: true, can_supplement: true }
      : {};
    let request!: ReturnType<typeof sendProjectMessage>;
    const send: Parameters<typeof ChatComposer>[0]["onSend"] = async (content, attachmentIds, options) => {
      request = sendProjectMessage(binding, { content, attachmentIds, explicitQueue: !!options?.queue }, task);
      await request;
    };
    useChatDraftsStore.getState().setDraft(scope, " Owner message ");
    if (variant === "mention") useMentionDraftStore.getState().toggle(issue, scope);
    if (variant === "attachment") {
      await findButton(renderChat(send).tree, "composer.upload_file").props.onPress();
    }
    const first = renderChat(send, task);
    findButton(first.tree, variant === "explicit queue" ? "composer.queue" : "composer.send").props.onPress();
    unmount();
    expect(useChatDraftsStore.getState().drafts[scope]).toBeUndefined();
    expect(useChatDraftsStore.getState().attachments[scope]).toBeUndefined();
    expect(useMentionDraftStore.getState().scoped[scope]).toBeUndefined();
    await expect(request).rejects.toThrow("Lost receipt");
    await vi.waitFor(() => expect(useChatDraftsStore.getState().drafts[scope]).toBe(" Owner message "));

    task = { ...receipt, status: "queued", can_supplement: false, supports_queue: true };
    const reopened = renderChat(send, task);
    if (variant === "attachment") {
      expect(reopened.chips?.attachments).toMatchObject([{ id: "file", filename: "test.txt", status: "completed" }]);
    }
    if (variant === "mention") expect(reopened.chips?.mentions).toEqual([issue]);
    expect(JSON.parse(posts[0])).toEqual({
      content: {
        mention: "[TEST-1](mention://issue/issue) Owner message",
        attachment: "Owner message\n\n!file[test.txt](/api/attachments/file/download)",
      }[variant] ?? "Owner message",
      submission_id: expect.any(String),
      steer: variant !== "explicit queue",
      ...(variant === "attachment" ? { attachment_ids: ["file"] } : {}),
    });
    const retry = findButton(reopened.tree, "composer.send");
    expect(retry.props).toMatchObject({ disabled: false });
    retry.props.onPress();
    await expect(request).resolves.toMatchObject(receipt);
    expect(posts).toEqual([posts[0], posts[0]]);
    expect(useChatDraftsStore.getState().submissions[scope]).toBeUndefined();
    expect(renderChat(send, task).chips).toBeUndefined();
  },
);

it.each(["direct", "project"])("keeps %s uploads readable from the agent's text-only history", async (entry) => {
  vi.stubGlobal("expo", { uuidv4: () => crypto.randomUUID() });
  vi.stubGlobal("requestAnimationFrame", vi.fn());
  api.setToken("synthetic-member");
  const draftScope = entry === "project" ? scope : null;
  const files = new Map<string, Uint8Array>();
  const text = new TextEncoder().encode("synthetic report 719");
  const image = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="), c => c.charCodeAt(0));
  const assets = new Map([["file:///test", text], ["file:///photo", image]]);
  // React Native's FormData holds file descriptors until fetch reads them.
  vi.stubGlobal("FormData", NativeFormData);
  let posted!: { content: string; attachment_ids: string[] };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    expect(headers.get("X-Workspace-Slug")).toBe("test");
    expect(headers.get("Authorization")).toBe("Bearer synthetic-member");
    if (url.endsWith("/upload-file")) {
      if (!(init.body instanceof NativeFormData) || !init.body.file) throw new Error("Expected a native file upload");
      const asset = init.body.file;
      const id = crypto.randomUUID();
      files.set(id, assets.get(asset.uri)!);
      return Response.json({ id, filename: asset.name, url: "private-storage", download_url: "expired" });
    }
    expect(url).toBe(`https://api.example.test/api/chat/sessions/${entry === "project" ? "session" : "direct"}/messages`);
    posted = JSON.parse(String(init.body));
    return Response.json({ task_id: "task", message_id: "message", attachment_ids: posted.attachment_ids });
  });
  const send: Parameters<typeof ChatComposer>[0]["onSend"] = async (content, attachmentIds) => {
    if (entry === "project") return sendProjectMessage(binding, { content, attachmentIds, explicitQueue: false });
    return api.sendChatMessage("direct", content, { attachmentIds });
  };
  const render = () => renderChat(send, undefined, draftScope);
  await findButton(render().tree, "composer.upload_file").props.onPress();
  await findButton(render().tree, "composer.upload_image").props.onPress();
  const button = findButton(render().tree, "composer.send");
  expect(button.props).toMatchObject({ disabled: false });
  button.props.onPress();
  await vi.waitFor(() => expect(posted).toBeDefined());
  const [reportId, photoId] = files.keys();
  expect(posted.attachment_ids).toEqual([reportId, photoId]);
  expect(posted.content).toBe(
    `!file[test.txt](/api/attachments/${reportId}/download)\n\n![photo\\[1\\].png](/api/attachments/${photoId}/download)`,
  );
  // The transcript exposes only content. Recover IDs without consulting the receipt.
  const ids = [...posted.content.matchAll(/\/api\/attachments\/([\da-f-]+)\/download/g)].map(match => match[1]);
  expect(ids.map(id => files.get(id))).toEqual([text, image]);
  expect(Alert.alert).not.toHaveBeenCalled();
});

type NativeFile = { name: string; uri: string };
class NativeFormData {
  file?: NativeFile;
  append(name: string, value: NativeFile) {
    if (name === "file") this.file = value;
  }
}

it("requires retry or removal of failed chat uploads and warns on incomplete binding without replay", async () => {
  vi.stubGlobal("requestAnimationFrame", vi.fn());
  const upload = vi.fn()
    .mockRejectedValueOnce(new Error("Upload failed"))
    .mockResolvedValueOnce(Response.json({ id: "retry", filename: "test.txt", url: "storage" }));
  vi.stubGlobal("fetch", upload);
  useChatDraftsStore.getState().setDraft(scope, "check report");
  const send = vi.fn(async () => ({ message_id: "message", task_id: "task", created_at: "", attachment_ids: [] }));
  await findButton(renderChat(send).tree, "composer.upload_file").props.onPress();
  const failed = renderChat(send);
  expect(failed.chips?.attachments[0].status).toBe("failed");
  const button = findButton(failed.tree, "composer.send");
  expect(button.props).toMatchObject({ disabled: true });
  button.props.onPress();
  expect(send).not.toHaveBeenCalled();
  failed.chips!.onRetryAttachment!(failed.chips!.attachments[0].localId);
  expect(findButton(renderChat(send).tree, "composer.send").props).toMatchObject({ disabled: true });
  await vi.waitFor(() => expect(renderChat(send).chips?.attachments[0].status).toBe("completed"));
  findButton(renderChat(send).tree, "composer.send").props.onPress();
  await vi.waitFor(() => expect(Alert.alert).toHaveBeenCalledWith("alerts.attachments_missing"));
  expect(send).toHaveBeenCalledExactlyOnceWith(
    "check report\n\n!file[test.txt](/api/attachments/retry/download)", ["retry"], undefined,
  );
  expect(renderChat(send).chips).toBeUndefined();
});

it("keeps issue comments on the existing attachment ID contract", () => {
  hooks.localAttachments = [{
    localId: "one", localUri: "file:///one", filename: "one.txt", mimeType: "text/plain",
    id: "one", status: "completed",
  }];
  const onSubmit = vi.fn();
  const tree = MessageComposer({
    value: "comment", onChangeText: vi.fn(), onSubmit, uploadContext: { issueId: "issue" },
    mentionPickerPath: "/select-workspace", manageKeyboard: false,
  });
  findButton(tree, "composer.send").props.onPress();
  expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ content: "comment", attachmentIds: ["one"] }));
});

it.each(["file", "file cleared", "issue", "issue cleared", "no edit"])(
  "respects chip edits when an earlier project send fails after reopening (%s)",
  async (edit) => {
    const store = useChatDraftsStore.getState();
    const file = {
      localId: "old", localUri: "file:///old", filename: "old", mimeType: "text/plain",
      status: "completed" as const, id: "file",
    };
    store.setDraft(scope, "original");
    store.setAttachments(scope, [file]);
    useMentionDraftStore.getState().toggle(issue, scope);
    let reject!: (error: Error) => void;
    const request = new Promise<void>((_, fail) => { reject = fail; });
    const send = () => request;
    findButton(renderChat(send).tree, "composer.send").props.onPress();
    unmount();
    const newFile = { ...file, localId: "new", id: "new" };
    const newIssue = { ...issue, id: "new" };
    if (edit.startsWith("file")) store.setAttachments(scope, [newFile]);
    if (edit.startsWith("issue")) useMentionDraftStore.getState().toggle(newIssue, scope);
    const reopened = renderChat(send);
    if (edit === "file cleared") reopened.chips!.onRemoveAttachment("new");
    if (edit === "issue cleared") reopened.chips!.onRemoveMention("issue", "new");
    reject(new Error("Lost receipt"));
    await new Promise((done) => setTimeout(done, 0));
    unmount();
    const { chips } = renderChat(send);
    expect(useChatDraftsStore.getState().drafts[scope]).toBe(edit === "no edit" ? "original" : undefined);
    expect(chips?.attachments ?? []).toEqual(edit === "no edit" ? [file] : edit === "file" ? [newFile] : []);
    expect(chips?.mentions ?? []).toEqual(edit === "no edit" ? [issue] : edit === "issue" ? [newIssue] : []);
    for (const field of ["workspaceId", "userId", "projectId", "agentId", "sessionId"]) {
      const other = projectChatScope({ ...binding, [field]: "other" });
      expect(renderChat(send, undefined, other).chips).toBeUndefined();
    }
  },
);

it("reserves the chat toolbar while the multiline editor shrinks above the IME", () => {
  const { tree } = renderComposer();
  const editor = findElement<{ multiline: boolean; style: { minHeight: number; maxHeight: number; flexShrink: number } }>(
    tree, element => element.type === "TextInput",
  )!;
  expect(editor.props.multiline).toBe(true);
  expect(editor.props.style.flexShrink).toBe(1);
  expect(editor.props.style.minHeight).toBeGreaterThanOrEqual(36);
  expect(editor.props.style.maxHeight).toBeGreaterThan(editor.props.style.minHeight);
  expect(findElement(tree, element => element.type === "KeyboardStickyView")).toBeUndefined();
  for (const action of ["mention", "upload_file", "send"]) {
    expect(findButton(tree, `composer.${action}`)).toBeDefined();
  }
});


it.each([568, 600, 640, 780])("reserves Send and preserves the project draft as the IME changes at %i dp", (height) => {
  const store = useChatDraftsStore.getState();
  store.setDraft(scope, "multiple\nlines");
  store.setAttachments(scope, [{
    localId: "id", localUri: "file:///report", filename: "report", mimeType: "text/plain",
    status: "completed", id: "file",
  }]);
  useMentionDraftStore.getState().toggle(issue, scope);
  const onSend = vi.fn();
  for (const keyboard of [0, 320, 354, 380, 410, 320, 0]) {
    // In the original reproduction chat content started at 140, including
    // the 52dp tab strip. The measured frame now includes that strip.
    const available = height - 88 - Math.max(24, keyboard);
    const layout = chatLayout(available, 52);
    const { tree, chips } = renderChat(onSend, undefined, scope, layout.composer);
    expect(chips?.attachments[0].id).toBe("file");
    expect(chips?.mentions).toEqual([issue]);
    const editor = findElement<{ style: { minHeight: number }; value: string }>(
      tree, element => element.type === "TextInput",
    )!;
    expect(editor.props.value).toBe("multiple\nlines");
    // Use the rendered insets and row arrangement. A chip is 28dp with 2dp
    // scroll padding on each side. The toolbar buttons are 32dp square.
    type Insets = { style: { paddingTop: number; paddingBottom: number } };
    const padding = ({ style }: Insets) => style.paddingTop + style.paddingBottom;
    const toolbar = findElement<Insets & { className?: string }>(
      tree, element => element.props.className?.includes("flex-row") === true,
    )!;
    const chipBox = findElement<Insets & { children?: ReactElement }>(
      tree, element => element.props.children?.type === ComposerAttachmentRow,
    )!;
    const inline = findElement(toolbar, element => element.type === ComposerAttachmentRow);
    const card = findElement<{ style: { flexDirection?: string }[]; className?: string }>(
      tree, element => element.props.className?.includes("rounded-2xl") === true,
    )!;
    const horizontal = card.props.style.some(style => style?.flexDirection === "row");
    const controls = padding(toolbar.props) + 32;
    const line = editor.props.style.minHeight;
    const body = horizontal ? Math.max(line, controls) : line + controls;
    const minimum = padding(tree.props) + (horizontal ? 0 : 2) + body + (inline ? 0 : padding(chipBox.props) + 32);
    const fixed = (layout.scrollTabs ? 0 : 52) + (layout.composer === "standard" ? 37 : 0);
    expect(minimum + layout.historyHeight + fixed).toBeLessThanOrEqual(available);
    expect(layout.historyHeight).toBeGreaterThanOrEqual(20);
    const send = findButton(toolbar, "composer.send");
    expect(send.props).toMatchObject({ disabled: false });
    if (layout.composer !== "standard") {
      expect(send.props.className).toContain("sm:h-8");
    }
    if (!keyboard) expect(layout.scrollTabs).toBe(false);
  }
  expect(onSend).not.toHaveBeenCalled();
});

it.each([240, 250, 280, 320])("keeps an editable line, queue and send at %i dp", width => {
  const store = useChatDraftsStore.getState();
  store.setDraft(scope, "first\nlast");
  store.setAttachments(scope, [{
    localId: "file", localUri: "file:///report", filename: "report", mimeType: "text/plain",
    status: "completed", id: "file",
  }]);
  useMentionDraftStore.getState().toggle(issue, scope);
  const task = { task_id: "active", supports_queue: true, can_supplement: true };
  const { tree, chips } = renderChat(vi.fn(), task, scope, chatLayout(99).composer);
  const toolbar = findElement<{ style?: { width?: string } }>(tree, element => !!element.props.style?.width)!;
  const toolbarWidth = Math.round((width - 8) * parseFloat(toolbar.props.style!.width!) / 100);
  expect(width - 8 - toolbarWidth - 12).toBeGreaterThanOrEqual(60);
  // Fixed hide, queue and send buttons plus the queue gap leave at least
  // one button's worth of horizontally scrollable space for the other tools.
  expect(toolbarWidth - 3 * 32 - 16).toBeGreaterThanOrEqual(32);
  expect(chips?.mentions).toEqual([issue]);
  expect(chips?.attachments[0].id).toBe("file");
  expect(findButton(chips?.tools, "composer.upload_file")).toBeDefined();
  expect(findButton(toolbar, "composer.hide_keyboard")).toBeDefined();
  expect(findButton(toolbar, "composer.queue").props).toMatchObject({ disabled: false });
  expect(findButton(toolbar, "composer.send").props).toMatchObject({ disabled: false });
});
