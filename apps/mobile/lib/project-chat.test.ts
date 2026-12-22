// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatMessageSchema, ChatSessionSchema, EMPTY_PROJECT, ProjectSchema, WorkspaceSchema } from "@/data/schemas";
import { useChatDraftsStore } from "@/data/stores/chat-drafts-store";
import {
  isUserFollowup,
  matchesProjectChat,
  projectChatAccess,
  projectChatMessages,
  projectChatScope,
} from "./project-chat";

const project = ProjectSchema.parse({
  ...EMPTY_PROJECT, id: "project", workspace_id: "workspace",
  lead_agent_id: "lead", chat_session_id: "session",
});
const binding = {
  workspaceId: "workspace", projectId: "project", userId: "owner", role: "member" as const,
  agentId: "lead", sessionId: "session",
};
const session = ChatSessionSchema.parse({
  id: "session", workspace_id: "workspace", creator_id: "owner", project_id: "project",
  agent_id: "lead", is_project_main: true, status: "active",
});

describe("project chat access", () => {
  it("shows the access notice for a guest with hidden flags and availability for a legacy member", () => {
    const legacy = { ...project, lead_agent_id: undefined, chat_session_id: undefined };
    expect(projectChatAccess(legacy, "workspace", "guest", "guest", false)).toBe("forbidden");
    expect(projectChatAccess(legacy, "workspace", "owner", "member", false)).toBe("unavailable");
  });

  it("requires the workspace feature and distinguishes an unset lead from a legacy response", () => {
    const workspace = WorkspaceSchema.parse({ id: "workspace", feature_flags: { multica_v1: true } });
    expect(workspace.feature_flags?.multica_v1).toBe(true);
    expect(WorkspaceSchema.parse({ id: "workspace" }).feature_flags).toBeUndefined();
    expect(projectChatAccess(project, "workspace", "owner", "member", false)).toBe("unavailable");
    expect(projectChatAccess({ ...project, lead_agent_id: undefined }, "workspace", "owner", "member", true)).toBe("unavailable");
    expect(projectChatAccess({ ...project, lead_agent_id: null }, "workspace", "owner", "member", true)).toBe("unconfigured");
    expect(projectChatAccess({ ...project, chat_session_id: null }, "workspace", "owner", "member", true)).toBe("unavailable");
  });

  it("requires membership and rejects a known non-owner before fetching history", () => {
    expect(projectChatAccess(project, "workspace", "owner", "guest", true)).toBe("forbidden");
    expect(projectChatAccess(project, "workspace", "owner", null, true)).toBe("forbidden");
    expect(projectChatAccess(project, "other", "owner", "member", true)).toBe("forbidden");
    expect(projectChatAccess({ ...project, chat_session_owner_id: "other" }, "workspace", "owner", "admin", true)).toBe("forbidden");
  });

  it("checks the private main session even when the project omits its owner", () => {
    expect(projectChatAccess(project, "workspace", "owner", "member", true)).toEqual(binding);
    expect(matchesProjectChat(binding, session)).toBe(true);
    expect(matchesProjectChat(binding, null)).toBe(false);
    for (const field of ["id", "workspace_id", "creator_id", "project_id", "agent_id"]) {
      expect(matchesProjectChat(binding, { ...session, [field]: "other" })).toBe(false);
    }
    expect(matchesProjectChat(binding, { ...session, is_project_main: false })).toBe(false);
    expect(matchesProjectChat(binding, { ...session, is_project_main: undefined })).toBe(false);
  });
});

it("prepends earlier pages, keeps the latest copy, and hides system inputs and unrelated rows", () => {
  const row = (id: string, message_kind = "message", content = id) => ChatMessageSchema.parse({
    id, chat_session_id: "session", message_kind, content, role: "assistant",
  });
  const messages = projectChatMessages("session", [
    { limit: 50, has_more: true, messages: [row("b"), row("notice", "project_notice"), row("c")] },
    { limit: 50, has_more: false, messages: [
      row("kickoff", "project_kickoff"), row("a"), row("checkin", "project_checkin"), row("w", "wakeup"),
      { ...row("other"), chat_session_id: "unrelated" }, row("b", "message", "older copy"),
    ] },
  ]);
  expect(messages.map((m) => m.content)).toEqual(["a", "b", "notice", "c"]);
  expect(messages[2].message_kind).toBe("project_notice");
  const task = { task_id: "t", message_id: "a", created_at: "", status: "queued" };
  expect(isUserFollowup(task)).toBe(true);
  expect(isUserFollowup({ ...task, message_kind: "project_checkin" })).toBe(false);
  expect(isUserFollowup({ ...task, wakeup_id: "w" })).toBe(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
  useChatDraftsStore.setState({ drafts: {}, submissions: {} });
});

it("isolates drafts and retains a retry id only for the same unacknowledged payload", () => {
  vi.stubGlobal("expo", { uuidv4: () => crypto.randomUUID() });
  const store = useChatDraftsStore.getState();
  const scope = projectChatScope(binding);
  store.setDraft(scope, "draft");
  const intent = { content: "first", attachmentIds: ["file"], explicitQueue: false };
  const first = store.prepareSubmission(scope, intent);
  expect(store.prepareSubmission(scope, intent)).toBe(first);
  for (const field of ["workspaceId", "projectId", "userId", "sessionId", "agentId"]) {
    const other = projectChatScope({ ...binding, [field]: "other" });
    expect(useChatDraftsStore.getState().drafts[other]).toBeUndefined();
    expect(store.prepareSubmission(other, intent).submissionId).not.toBe(first.submissionId);
  }
  const edited = store.prepareSubmission(scope, { ...intent, content: "edited" });
  expect(edited.submissionId).not.toBe(first.submissionId);
  store.acceptSubmission(scope, first.submissionId);
  expect(useChatDraftsStore.getState().submissions[scope]).toBe(edited);
  const changedFile = store.prepareSubmission(scope, { ...edited, attachmentIds: ["other"] });
  expect(changedFile.submissionId).not.toBe(edited.submissionId);
  const queued = store.prepareSubmission(scope, { ...changedFile, explicitQueue: true });
  expect(queued.queue).toBe(true);
  expect(queued.submissionId).not.toBe(changedFile.submissionId);
});
