// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "./api";
import { sendProjectMessage } from "./queries/chat";
import { useChatDraftsStore } from "./stores/chat-drafts-store";
import { EMPTY_ISSUE_FALLBACK } from "./schemas";

// api.ts refuses to load without a base URL; set it before the import runs.
vi.hoisted(() => {
  process.env.EXPO_PUBLIC_API_URL = "https://api.example.test";
});

// The real store pulls in expo-secure-store; the client only needs the slug.
const workspace = vi.hoisted(() => ({ slug: null as string | null }));
vi.mock("@/data/workspace-store", () => ({ getCurrentSlug: () => workspace.slug }));
afterEach(() => { workspace.slug = null; });
vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  Networking: { clearCookies: (done: (cleared: boolean) => void) => done(false) },
}));
vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "0.1.1" } } }));
vi.mock("expo-secure-store", () => ({ getItemAsync: async () => null }));

describe("mobile push response compatibility", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("refuses navigation when the original resource cannot be parsed", async () => {
    const fetch = vi.fn(async () => Response.json({ workspace: "../private", issue_id: "invalid" }));
    vi.stubGlobal("fetch", fetch);
    expect(await api.recheckPushTarget({ kind: "issue", workspace_id: "source-id", workspace: "source",
      issue_id: "issue", comment_id: null })).toBe(false);
    expect(fetch).toHaveBeenCalledWith("https://api.example.test/api/issues/issue", expect.objectContaining({
      headers: expect.objectContaining({ "X-Workspace-ID": "source-id" }),
    }));
    expect(await api.recheckPushTarget({ kind: "chat", workspace_id: "source-id", workspace: "source",
      chat_session_id: "chat", message_id: "message" })).toBe(false);
    expect(fetch).toHaveBeenLastCalledWith("https://api.example.test/api/chat/sessions/chat", expect.objectContaining({
      headers: expect.objectContaining({ "X-Workspace-ID": "source-id" }),
    }));
  });

  it("requires the original resource ID and source workspace to match for both target types", async () => {
    const issue = { kind: "issue" as const, workspace_id: "source", workspace: "source", issue_id: "issue", comment_id: null };
    const chat = { kind: "chat" as const, workspace_id: "source", workspace: "source", chat_session_id: "chat", message_id: "message" };
    for (const [target, body] of [[issue, { ...EMPTY_ISSUE_FALLBACK, id: "issue", workspace_id: "source" }],
      [chat, { id: "chat", workspace_id: "source", status: "active" }]] as const) {
      vi.stubGlobal("fetch", vi.fn(async () => Response.json(body)));
      expect(await api.recheckPushTarget(target)).toBe(true);
      vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...body, workspace_id: "other" })));
      expect(await api.recheckPushTarget(target)).toBe(false);
      vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...body, id: "other" })));
      expect(await api.recheckPushTarget(target)).toBe(false);
    }
  });

  it.each(["issue", "chat"] as const)("rechecks a source %s while a different workspace is active", async (kind) => {
    workspace.slug = "current";
    const shared = { workspace_id: "source-id", workspace: "source" };
    const target = kind === "chat"
      ? { ...shared, kind, chat_session_id: "chat", message_id: "message" }
      : { ...shared, kind, issue_id: "issue", comment_id: null };
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      // The original upstream gives slug precedence over ID.
      const selected = headers["X-Workspace-Slug"] || headers["X-Workspace-ID"];
      return selected === "source-id" ? Response.json(kind === "chat"
        ? { id: "chat", workspace_id: "source-id", status: "active" }
        : { ...EMPTY_ISSUE_FALLBACK, id: "issue", workspace_id: "source-id" })
        : Response.json({}, { status: 404 });
    });
    vi.stubGlobal("fetch", fetch);
    await expect(api.recheckPushTarget(target)).resolves.toBe(true);
    expect(workspace.slug).toBe("current");
    expect(fetch.mock.calls[0][1]?.headers).not.toHaveProperty("X-Workspace-Slug");
    for (const status of [403, 404]) {
      fetch.mockResolvedValueOnce(Response.json({}, { status }));
      await expect(api.recheckPushTarget(target)).rejects.toMatchObject({ status });
      expect(workspace.slug).toBe("current");
    }
  });

  it("acknowledges a loaded issue through the existing group-read endpoint", async () => {
    const fetch = vi.fn(async () => Response.json({ count: 2 }));
    vi.stubGlobal("fetch", fetch);
    await api.markIssueInboxRead("issue");
    expect(fetch).toHaveBeenCalledWith("https://api.example.test/api/inbox/issues/issue/read",
      expect.objectContaining({ method: "POST" }));
  });
});

describe("api.listAgents", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [undefined, "/api/agents"],
    [{ includeArchived: false }, "/api/agents"],
    [{ includeArchived: true }, "/api/agents?include_archived=true"],
  ])("with %j requests %s", async (opts, path) => {
    const fetchMock = vi.fn(async () => Response.json([]));
    vi.stubGlobal("fetch", fetchMock);
    await expect(api.listAgents(opts)).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      `https://api.example.test${path}`,
      expect.objectContaining({
        credentials: "omit",
        headers: expect.objectContaining({ "X-Client-OS": "android", "X-Client-Version": "0.1.1" }),
      }),
    );
  });
});

// The server leaves guests out of the member list unless the caller declares
// it can render them; useIsGuest reads the caller's own row from that list.
describe("api.listMembers", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("advertises the guest capability", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json([]));
    vi.stubGlobal("fetch", fetchMock);
    await api.listMembers("ws-1");
    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(headers["X-Client-Capabilities"]).toBe("workspace-guests-v1");
  });
});

describe("api.listChildIssues", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([{}, { issues: null }, { issues: [{ id: 123 }] }])("handles missing or malformed children in %j", async (body) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(body)));
    await expect(api.listChildIssues("parent-1")).resolves.toEqual({ issues: [] });
  });

  it("uses the dedicated endpoint with cancellation and propagates load failures", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn(async () => Response.json({ error: "Unavailable" }, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(api.listChildIssues("parent-1", { signal: controller.signal })).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.example.test/api/issues/parent-1/children",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });
});

describe("api.quickCreateIssue", () => {
  afterEach(() => vi.unstubAllGlobals());

  const request = { agent_id: "agent-1", prompt: "Add an Android smoke test" };

  it.each([undefined, "project-1"])("sends the quick-create request with project %s", async (projectId) => {
    const fetchMock = vi.fn(async () => Response.json({}, { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);

    const body = { ...request, project_id: projectId };
    await expect(api.quickCreateIssue(body)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      "https://api.example.test/api/issues/quick-create",
      expect.objectContaining({ method: "POST", body: JSON.stringify(body) }),
    );
  });

  it("preserves the server's rejection reason", async () => {
    const body = { code: "agent_unavailable", reason: "Runtime is offline" };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(body, { status: 422 })));

    await expect(api.quickCreateIssue(request)).rejects.toMatchObject({ status: 422, body });
  });

  it("sends a squad to quick-create without substituting its leader as agent_id", async () => {
    const fetchMock = vi.fn(async () => Response.json({ task_id: "run-1" }, { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);
    const body = { squad_id: "squad-1", prompt: "Ship the feature", project_id: "project-1" };
    await expect(api.quickCreateIssue(body)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      "https://api.example.test/api/issues/quick-create",
      expect.objectContaining({ method: "POST", body: JSON.stringify(body) }),
    );
  });

  it.each([
    [403, { error: "you do not have permission to assign work to this squad" }],
    [400, { error: "squad is archived" }],
    [422, { code: "daemon_version_unsupported", reason: "Update the runtime" }],
  ])("keeps the squad rejection payload for status %s", async (status, body) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(body, { status })));
    await expect(api.quickCreateIssue({ squad_id: "squad-1", prompt: "Ship it" }))
      .rejects.toMatchObject({ status, body });
  });
});

describe("api.deleteComment", () => {
  const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));

  beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("passes a rejected delete to the session's unauthorized handler", async () => {
    const onUnauthorized = vi.fn();
    api.setOptions({ onUnauthorized });
    vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(Response.json({}, { status: 401 }));
    try {
      await expect(api.deleteComment("reply", { keepReplies: true, workspaceId: "ws" }))
        .rejects.toMatchObject({ status: 401 });
      expect(onUnauthorized).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      api.setOptions({ onUnauthorized: undefined });
    }
  });

  it("binds the workspace even if the active slug has changed", async () => {
    workspace.slug = "another-workspace";
    await api.deleteComment("reply", { keepReplies: true, workspaceId: "original" });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      "https://api.example.test/api/comments/reply/keep-replies",
      expect.objectContaining({
        method: "DELETE",
        headers: expect.objectContaining({ "X-Workspace-ID": "original" }),
      }),
    );
    expect(fetchMock).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      headers: expect.objectContaining({ "X-Workspace-Slug": expect.anything() }),
    }));
  });

  // #8296: servers that keep a deleted comment's replies also route
  // /keep-replies; older servers do not, so a keep-replies delete that reaches
  // one fails instead of deleting the replies too.
  it.each([
    [{ keepReplies: true }, "https://api.example.test/api/comments/comment-1/keep-replies"],
    [{ keepReplies: false }, "https://api.example.test/api/comments/comment-1"],
    [undefined, "https://api.example.test/api/comments/comment-1"],
  ])("with %j sends DELETE %s", async (opts, url) => {
    await api.deleteComment("comment-1", opts);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(url, expect.objectContaining({ method: "DELETE" }));
  });
});


describe("api.listIssues requester compatibility", () => {
  afterEach(() => vi.unstubAllGlobals());
  it.each([false, true])("checks server support before returning Created rows (supported=%s)", async (supported) => {
    const fetchMock = vi.fn(async (_url: string) => Response.json({ issues: [], total: 0, ...(supported ? { created_by_user_id: "me" } : {}) }));
    vi.stubGlobal("fetch", fetchMock);
    await api.listIssues({ created_by_user_id: "me" });
    expect(fetchMock).toHaveBeenCalledTimes(supported ? 1 : 2);
    if (!supported) expect(String(fetchMock.mock.calls[1]?.[0])).toContain("creator_id=me");
  });
  it("sends page ordering using the server's sort and direction parameters", async () => {
    const fetchMock = vi.fn(async (_url: string) => Response.json({ issues: [], total: 0 }));
    vi.stubGlobal("fetch", fetchMock);
    await api.listIssues({ limit: 100, offset: 200, sort_by: "created_at", sort_direction: "asc" });
    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(Object.fromEntries(url.searchParams)).toEqual({
      limit: "100", offset: "200", sort: "created_at", direction: "asc",
    });
  });
});

describe("api.sendChatMessage steering", () => {
  const accepted = {
    message_id: "message-1",
    task_id: "task-1",
    created_at: "2026-11-16T00:00:00Z",
  };

  afterEach(() => vi.unstubAllGlobals());

  // The server decides whether a send can join the running reply; the client
  // only states intent. Default sends ask to steer, the explicit queue does not.
  it.each([
    [undefined, true],
    [{ attachmentIds: ["attachment-1"] }, true],
    [{ queue: false }, true],
    [{ queue: true }, false],
  ])("with %j sends steer=%s", async (opts, steer) => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json(accepted, { status: 201 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await api.sendChatMessage("session-1", "use the new path", opts);

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.steer).toBe(steer);
    expect(body.content).toBe("use the new path");
  });
});

describe("native attachment metadata", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the upload binding fields and returns a usable attachment id", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({
      id: "attachment-1",
      workspace_id: "workspace-1",
      issue_id: "issue-1",
      comment_id: null,
      filename: "report.txt",
      url: "/uploads/report.txt",
      download_url: "/api/attachments/attachment-1/download",
      content_type: "text/plain",
      size_bytes: 12,
      created_at: "2026-12-20T00:00:00Z",
    }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.uploadFile(
      { uri: "file:///report.txt", name: "report.txt", type: "text/plain" },
      { issueId: "issue-1" },
    )).resolves.toMatchObject({ id: "attachment-1", filename: "report.txt" });

    const body = fetchMock.mock.calls[0]?.[1]?.body as FormData;
    expect(body.get("issue_id")).toBe("issue-1");
    expect(body.get("comment_id")).toBeNull();
  });

  it("rejects an upload response without an attachment id", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      id: "",
      filename: "report.txt",
      url: "/uploads/report.txt",
    })));

    await expect(api.uploadFile(
      { uri: "file:///report.txt", name: "report.txt", type: "text/plain" },
      { issueId: "issue-1" },
    )).rejects.toMatchObject({ message: "Upload response invalid" });
  });

  it("falls back to the validated inline URL when the optional download-intent field drifts", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      id: "attachment-1", filename: "report.txt", url: "/uploads/report.txt",
      download_url: "/api/attachments/attachment-1/signed-download?sig=s",
      attachment_download_url: 123,
    })));
    const metadata = await api.getAttachmentForDownload("attachment-1");
    expect(metadata.attachment_download_url).toBe("");
    expect(metadata.download_url).toBe("/api/attachments/attachment-1/signed-download?sig=s");
  });
});

describe("native attachment preview content", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads a text body from the workspace-scoped endpoint", async () => {
    const fetchMock = vi.fn(async () => new Response("# Preview"));
    vi.stubGlobal("fetch", fetchMock);
    await expect(api.getAttachmentTextContent("attachment-1", "test-workspace")).resolves.toBe("# Preview");
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      "https://api.example.test/api/attachments/attachment-1/content",
      expect.objectContaining({
        credentials: "omit",
        headers: expect.objectContaining({ "X-Workspace-Slug": "test-workspace" }),
        signal: expect.any(AbortSignal),
      }),
    );
  });
});

describe("private project chat API", () => {
  afterEach(() => vi.unstubAllGlobals());
  const signal = new AbortController().signal;
  const cursor = { created_at: "2026-12-20T10:00:00.123456789+08:00", id: "boundary" };

  it.each([false, true])("replays a lost acceptance after pending state changes (initially queued=%s)", async (queued) => {
    vi.stubGlobal("expo", { uuidv4: () => crypto.randomUUID() });
    useChatDraftsStore.setState({ submissions: {} });
    const binding = {
      workspaceId: "workspace", projectId: "project", userId: "owner", role: "member" as const,
      agentId: "lead", sessionId: "session",
    };
    const intent = { content: "next", attachmentIds: [crypto.randomUUID()], explicitQueue: false };
    const busy = { task_id: "active", status: "queued", can_supplement: false, supports_queue: true };
    // Model the server receipt lookup before inserting either row. A reused
    // key with a changed fingerprint must conflict, not silently replay.
    const receipts = new Map<string, { body: string; message_id: string; task_id: string }>();
    const messages: string[] = [];
    const tasks: string[] = [];
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("https://api.example.test/api/chat/sessions/session/messages");
      const body = String(init.body);
      const { submission_id, content, attachment_ids, steer } = JSON.parse(body);
      const receipt = receipts.get(submission_id);
      if (receipt) {
        if (receipt.body !== body) return Response.json({}, { status: 409 });
        return Response.json(receipt);
      }
      expect(content).toBe(intent.content);
      expect(attachment_ids).toEqual(intent.attachmentIds);
      expect(steer).toBe(!queued);
      const accepted = { body, message_id: crypto.randomUUID(), task_id: crypto.randomUUID() };
      messages.push(accepted.message_id);
      tasks.push(accepted.task_id);
      receipts.set(submission_id, accepted);
      if (messages.length === 1) throw new TypeError("Lost response");
      return Response.json(accepted);
    });
    vi.stubGlobal("fetch", fetch);
    const initial = queued ? busy : {};
    await expect(sendProjectMessage(binding, intent, initial)).rejects.toThrow();
    const retry = await sendProjectMessage(binding, { ...intent, attachmentIds: [...intent.attachmentIds] },
      queued ? {} : { ...busy, task_id: tasks[0] });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(messages).toEqual([retry.message_id]);
    expect(tasks).toEqual([retry.task_id]);
    const next = await sendProjectMessage(binding, intent, initial);
    expect(messages).toEqual([retry.message_id, next.message_id]);
    expect(tasks).toEqual([retry.task_id, next.task_id]);
  });

  it("reads the bound session and passes both cursor fields without losing timestamp precision", async () => {
    workspace.slug = "current";
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ id: "sid", project_id: "pid", is_project_main: true }))
      .mockResolvedValueOnce(Response.json({ messages: [], limit: 50, has_more: true, next_cursor: cursor }))
      .mockResolvedValueOnce(Response.json({ messages: [], limit: 50, has_more: false }));
    vi.stubGlobal("fetch", fetch);
    expect(await api.getChatSession("sid", signal)).toMatchObject({ project_id: "pid", is_project_main: true });
    const page = await api.listProjectChatPage("sid", null, signal);
    await api.listProjectChatPage("sid", page.next_cursor!, signal);
    expect(fetch.mock.calls[0][0]).toBe("https://api.example.test/api/chat/sessions/sid");
    expect(fetch.mock.calls[1][0]).toBe("https://api.example.test/api/chat/sessions/sid/messages/page?limit=50");
    const params = new URL(String(fetch.mock.calls[2][0])).searchParams;
    expect(params.get("before_created_at")).toBe(cursor.created_at);
    expect(params.get("before_id")).toBe(cursor.id);
    expect(fetch.mock.calls[2][1]?.headers).toMatchObject({ "X-Workspace-Slug": "current" });
  });

  it("falls back to the full transcript only for a first-page 404", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({}, { status: 404 }))
      .mockResolvedValueOnce(Response.json([{ id: "one", chat_session_id: "sid" }]))
      .mockResolvedValueOnce(Response.json({}, { status: 404 }))
      .mockResolvedValueOnce(Response.json({}, { status: 403 }));
    vi.stubGlobal("fetch", fetch);
    expect(await api.listProjectChatPage("sid", null, signal)).toMatchObject({ has_more: false, messages: [{ id: "one" }] });
    expect(fetch.mock.calls[1][0]).toBe("https://api.example.test/api/chat/sessions/sid/messages");
    await expect(api.listProjectChatPage("sid", cursor, signal)).rejects.toMatchObject({ status: 404 });
    await expect(api.listProjectChatPage("sid", null, signal)).rejects.toMatchObject({ status: 403 });
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("rejects malformed sessions and incomplete pages", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ project_id: "pid" }))
      .mockResolvedValueOnce(Response.json({ limit: 50, has_more: true, messages: [] }));
    vi.stubGlobal("fetch", fetch);
    expect(await api.getChatSession("sid", signal)).toBeNull();
    await expect(api.listProjectChatPage("sid", null, signal)).rejects.toThrow("Invalid chat history page");
  });

  it("sends an idempotency key with attachments and explicit queue intent", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ message_id: "m", task_id: "t" }));
    vi.stubGlobal("fetch", fetch);
    await api.sendChatMessage("sid", "next", { submissionId: "retry", attachmentIds: ["file"], queue: true });
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({
      submission_id: "retry", attachment_ids: ["file"], content: "next", steer: false,
    });
  });
});
