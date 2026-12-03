// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import { invalidateSessionEpoch } from "@/data/session-epoch";
import { TaskPushBridge } from "./task-push-bridge";

const state = vi.hoisted(() => ({
  effect: null as (() => (() => void)) | null,
  resume: null as ((value: string) => void) | null,
  synchronize: vi.fn(), resolve: vi.fn(), ack: vi.fn(), push: vi.fn(),
}));
vi.mock("react", () => ({ useEffect: (effect: () => (() => void)) => { state.effect = effect; } }));
vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: (_: string, fn: (value: string) => void) => {
    state.resume = fn;
    return { remove: vi.fn() };
  } },
}));
vi.mock("@react-native-community/netinfo", () => ({ default: { addEventListener: () => vi.fn() } }));
vi.mock("expo-router", () => ({ router: { push: state.push } }));
vi.mock("@/data/auth-store", () => ({
  useAuthStore: (select: (value: { user: { id: string } }) => unknown) => select({ user: { id: "user" } }),
}));
vi.mock("@/data/push/native", () => ({
  taskPush: { addListener: () => ({ remove: vi.fn() }) },
}));
vi.mock("@/data/push/session", () => ({
  acknowledgePushTap: state.ack, clearPushSession: vi.fn(), flushPushRevocations: vi.fn(),
  resolvePushTap: state.resolve, synchronizePush: state.synchronize,
}));

const opened = { deliveryID: "delivery", target: {
  kind: "issue", workspace: "demo", issue_id: "issue", comment_id: "comment",
} };

beforeEach(() => {
  vi.resetAllMocks();
  invalidateSessionEpoch();
  state.synchronize.mockResolvedValue(undefined);
  state.resolve.mockResolvedValue(null);
});

it("coalesces overlapping refreshes and acknowledges after navigation", async () => {
  let complete!: (value: typeof opened) => void;
  state.resolve.mockReturnValueOnce(new Promise((resolve) => { complete = resolve; }));
  TaskPushBridge();
  const cleanup = state.effect!();
  await vi.waitFor(() => expect(state.resolve).toHaveBeenCalledTimes(1));
  state.resume!("active");
  state.resume!("active");
  complete(opened);
  await vi.waitFor(() => expect(state.ack).toHaveBeenCalledExactlyOnceWith("delivery"));
  expect(state.push).toHaveBeenCalledExactlyOnceWith({
    pathname: "/[workspace]/issue/[id]",
    params: { workspace: "demo", id: "issue", highlight: "comment", h: "delivery" },
  });
  expect(state.push.mock.invocationCallOrder[0]).toBeLessThan(state.ack.mock.invocationCallOrder[0]!);
  cleanup();
});

it("opens the source workspace chat list only after authenticated resolution", async () => {
  state.resolve.mockResolvedValue({ deliveryID: "chat-delivery", target: {
    kind: "chat", workspace: "second", chat_session_id: "session", message_id: "message",
  } });
  TaskPushBridge();
  const cleanup = state.effect!();
  await vi.waitFor(() => expect(state.ack).toHaveBeenCalledWith("chat-delivery"));
  expect(state.push).toHaveBeenCalledWith({
    pathname: "/[workspace]/chat-sessions", params: { workspace: "second" },
  });
  cleanup();
});

it("retains an unacknowledged tap when navigation throws and retries on resume", async () => {
  state.resolve.mockResolvedValue(opened);
  state.push.mockImplementationOnce(() => { throw new Error("router unavailable"); });
  TaskPushBridge();
  const cleanup = state.effect!();
  await vi.waitFor(() => expect(state.push).toHaveBeenCalledTimes(1));
  expect(state.ack).not.toHaveBeenCalled();
  state.resume!("active");
  await vi.waitFor(() => expect(state.ack).toHaveBeenCalledExactlyOnceWith("delivery"));
  cleanup();
});

it("does not navigate or acknowledge after the bridge is disposed", async () => {
  let complete!: (value: typeof opened) => void;
  state.resolve.mockReturnValueOnce(new Promise((resolve) => { complete = resolve; }));
  TaskPushBridge();
  const cleanup = state.effect!();
  await vi.waitFor(() => expect(state.resolve).toHaveBeenCalledTimes(1));
  cleanup();
  complete(opened);
  await Promise.resolve();
  await Promise.resolve();
  expect(state.push).not.toHaveBeenCalled();
  expect(state.ack).not.toHaveBeenCalled();
});
