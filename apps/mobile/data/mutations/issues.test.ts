// @vitest-environment node
import { MutationObserver, onlineManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import { EMPTY_APP_CONFIG } from "@multica/core/api/schemas";
import type { AgentTask, Issue, Label, TimelineEntry, UpdateIssueRequest } from "@multica/core/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/data/api";
import { appConfigOptions } from "@/data/queries/billing";
import { inboxKeys } from "@/data/queries/inbox";
import { issueKeys } from "@/data/queries/issue-keys";
import { issueDetailOptions, issueListOptions } from "@/data/queries/issues";
import { myIssueListOptions } from "@/data/queries/my-issues";
import {
  patchIssueDetail,
  patchIssueLabels,
  patchIssuesList,
  patchMyIssuesList,
} from "@/data/realtime/issue-ws-updaters";
import {
  useAttachLabel,
  useCancelTask,
  useCreateIssue,
  useDeleteComment,
  useDeleteIssue,
  useDetachLabel,
  useUpdateIssue,
} from "./issues";

const state = vi.hoisted(() => ({
  qc: undefined as unknown as QueryClient,
  wsId: "workspace-1",
  observer: undefined as unknown as MutationObserver<unknown, unknown, unknown, unknown>,
  reuseObserver: false,
  result: () => ({} as { isPending: boolean; isPaused: boolean; isSuccess: boolean; isError: boolean }),
}));

vi.mock("@tanstack/react-query", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-query")>();
  return {
    ...actual,
    useQueryClient: () => state.qc,
    // Drive the hook's options through a real MutationObserver so the test
    // runs the same mutate → onSuccess → onSettled lifecycle as the app.
    useMutation: (
      options: ConstructorParameters<typeof actual.MutationObserver>[1],
    ) => {
      const observer = state.reuseObserver
        ? state.observer
        : new actual.MutationObserver(state.qc, options);
      observer.setOptions(options);
      state.observer = observer;
      state.result = () => observer.getCurrentResult();
      return { mutateAsync: (variables: unknown) => observer.mutate(variables) };
    },
  };
});

vi.mock("@/data/api", () => ({
  api: {
    createIssue: vi.fn(),
    deleteComment: vi.fn(async () => undefined),
    cancelTaskById: vi.fn(async () => undefined),
    deleteIssue: vi.fn(async () => undefined),
    getIssue: vi.fn(),
    listIssues: vi.fn(),
    updateIssue: vi.fn(async () => ({} as Issue)),
    attachLabel: vi.fn(),
    detachLabel: vi.fn(),
  },
}));

vi.mock("@/data/auth-store", () => ({ useAuthStore: vi.fn() }));

vi.mock("@/data/workspace-store", () => ({
  useWorkspaceStore: Object.assign((
    selector: (s: { currentWorkspaceId: string }) => unknown,
  ) => selector({ currentWorkspaceId: state.wsId }), {
    getState: () => ({ currentWorkspaceId: state.wsId }),
  }),
}));

const wsId = "workspace-1";
const issueId = "issue-1";
const timelineKey = issueKeys.timeline(wsId, issueId);

beforeEach(() => {
  vi.mocked(api.getIssue).mockReset();
  vi.mocked(api.listIssues).mockReset();
  vi.mocked(api.updateIssue).mockReset();
  vi.mocked(api.attachLabel).mockReset();
  vi.mocked(api.detachLabel).mockReset();
});

it.each([0, 1])("refreshes the parent's %i existing children on create without a socket event", async (count) => {
  state.qc = new QueryClient();
  const key = issueKeys.children(wsId, issueId);
  const existing = count ? [{ id: "older" }] : [];
  const child = { id: "new", parent_issue_id: issueId, title: "New" } as Issue;
  state.qc.setQueryData(key, existing);
  const observer = new QueryObserver(state.qc, {
    queryKey: key, staleTime: Infinity, queryFn: async () => [...existing, child],
  });
  const unsubscribe = observer.subscribe(() => {});
  try {
    vi.mocked(api.createIssue).mockResolvedValueOnce(child);
    await useCreateIssue().mutateAsync({ title: child.title, parent_issue_id: issueId });
    await vi.waitFor(() => expect(state.qc.getQueryData(key)).toEqual([...existing, child]));
  } finally {
    unsubscribe();
  }
});

it("refreshes issue lists and inbox projections after completing an issue", async () => {
  state.qc = new QueryClient();
  const previous = { id: issueId, status: "todo", revision: 1 } as Issue;
  const completed = { ...previous, status: "done", revision: 2 } as Issue;
  const detailKey = issueKeys.detail(wsId, issueId);
  const listKeys = [
    issueKeys.list(wsId),
    issueKeys.myList(wsId, "assigned", {}),
    issueKeys.projectList(wsId, "project-1"),
    inboxKeys.list(wsId),
    inboxKeys.unreadSummary(),
  ];
  state.qc.setQueryData(detailKey, previous);
  for (const key of listKeys) {
    state.qc.setQueryData(key, []);
  }
  vi.mocked(api.getIssue).mockResolvedValueOnce(previous);
  vi.mocked(api.updateIssue).mockResolvedValueOnce(completed);

  await useUpdateIssue(issueId, { requireOpen: true }).mutateAsync({ status: "done" });

  expect(api.getIssue).toHaveBeenCalledExactlyOnceWith(issueId);
  expect(api.updateIssue).toHaveBeenCalledExactlyOnceWith(issueId, {
    status: "done", expected_revision: 1,
  });
  expect(state.qc.getQueryData(detailKey)).toEqual(completed);
  for (const key of listKeys) {
    expect(state.qc.getQueryState(key)?.isInvalidated).toBe(true);
  }
});

it("does not update a task closed after the completion sheet opened", async () => {
  state.qc = new QueryClient();
  const detailKey = issueKeys.detail(wsId, issueId);
  const prior = { id: issueId, status: "todo", revision: 1 } as Issue;
  const closed = { ...prior, status: "shipped", status_category: "done", revision: 2 } as Issue;
  state.qc.setQueryData(detailKey, prior);
  vi.mocked(api.getIssue).mockResolvedValueOnce(closed);

  await useUpdateIssue(issueId, { requireOpen: true }).mutateAsync({ status: "done" });

  expect(api.updateIssue).not.toHaveBeenCalled();
  expect(state.qc.getQueryData(detailKey)).toEqual(closed);
});

function comment(id: string, parentId: string | null = null): TimelineEntry {
  return {
    type: "comment",
    id,
    actor_type: "member",
    actor_id: "user-1",
    created_at: "2026-09-11T07:00:00Z",
    content: `content of ${id}`,
    parent_id: parentId,
  };
}

// A thread whose root has a reply chain, plus an unrelated comment.
function seedThread() {
  state.qc.setQueryData<TimelineEntry[]>(timelineKey, [
    comment("comment-1"),
    comment("reply-1", "comment-1"),
    comment("reply-2", "reply-1"),
    comment("comment-2"),
  ]);
}

describe("useDeleteComment", () => {
  const target = { wsId, issueId, commentId: "comment-1", keepReplies: true };
  beforeEach(() => {
    state.wsId = wsId;
    state.reuseObserver = false;
    state.qc = new QueryClient();
    vi.mocked(api.deleteComment).mockClear();
  });
  afterEach(() => {
    onlineManager.setOnline(true);
    state.reuseObserver = false;
    state.wsId = wsId;
    state.qc.clear();
  });

  it("keeps the confirmed route and original cache after the row changes and unmounts", async () => {
    seedThread();
    const attachmentKey = issueKeys.attachments(wsId, issueId);
    state.qc.setQueryData(attachmentKey, [{ id: "shared" }]);
    const request = deferred();
    vi.mocked(api.deleteComment).mockReturnValueOnce(request.promise);
    const deletion = useDeleteComment(issueId, target.commentId);
    const unsubscribe = state.observer.subscribe(() => {});
    const pending = deletion.mutateAsync(target);
    expect(deletion.isDeleting()).toBe(true);
    expect(useDeleteComment(issueId, target.commentId).isDeleting()).toBe(true);
    state.qc.setQueryData(appConfigOptions().queryKey, EMPTY_APP_CONFIG);
    await vi.waitFor(() => expect(api.deleteComment).toHaveBeenCalledExactlyOnceWith(
      "comment-1", { keepReplies: true, workspaceId: wsId },
    ));
    expect(state.qc.getQueryData<TimelineEntry[]>(timelineKey)?.[0]?.content).toBe("content of comment-1");
    unsubscribe();
    state.wsId = "workspace-2";
    const otherKey = issueKeys.timeline(state.wsId, "other");
    const other = [comment("comment-1")];
    state.qc.setQueryData(otherKey, other);
    useDeleteComment("other", "comment-2");
    request.resolve();
    await pending;
    expect(deletion.isDeleting()).toBe(false);
    const timeline = state.qc.getQueryData<TimelineEntry[]>(timelineKey);
    expect(timeline?.map((e) => e.id)).toEqual(["comment-1", "reply-1", "reply-2", "comment-2"]);
    expect(timeline?.[0]).toMatchObject({ content: "", deleted_at: expect.any(String), attachments: [] });
    expect(state.qc.getQueryData(otherKey)).toEqual(other);
    expect(state.qc.getQueryState(otherKey)?.isInvalidated).toBe(false);
    expect(state.qc.getQueryState(attachmentKey)?.isInvalidated).toBe(true);
    expect(state.qc.getQueryData(attachmentKey)).toEqual([{ id: "shared" }]);
  });

  it("keeps a nested reply under its deleted parent and prunes the tombstone on last reply deletion", async () => {
    seedThread();
    await useDeleteComment(issueId, "reply-1").mutateAsync({ ...target, commentId: "reply-1" });
    const timeline = state.qc.getQueryData<TimelineEntry[]>(timelineKey);
    expect(timeline?.[1]?.deleted_at).toEqual(expect.any(String));
    expect(timeline?.[2]).toEqual(comment("reply-2", "reply-1"));
    await useDeleteComment(issueId, "reply-2").mutateAsync({ ...target, commentId: "reply-2" });
    expect(state.qc.getQueryData(timelineKey)).toEqual([comment("comment-1"), comment("comment-2")]);
  });

  it("reconciles a confirmed legacy delete with a single request", async () => {
    seedThread();
    await useDeleteComment(issueId, target.commentId).mutateAsync({ ...target, keepReplies: false });
    expect(api.deleteComment).toHaveBeenCalledExactlyOnceWith("comment-1", { keepReplies: false, workspaceId: wsId });
    expect(state.qc.getQueryData(timelineKey)).toEqual([comment("comment-2")]);
  });

  it.each(["offline", "workspace changed"])("does not queue or send a delete when %s", async (reason) => {
    const deletion = useDeleteComment(issueId, target.commentId);
    if (reason === "offline") onlineManager.setOnline(false);
    else state.wsId = "workspace-2";
    await expect(deletion.mutateAsync(target)).rejects.toThrow();
    onlineManager.setOnline(true);
    await state.qc.resumePausedMutations();
    expect(api.deleteComment).not.toHaveBeenCalled();
  });

  it("retains the timeline on failure and allows a new confirmation", async () => {
    seedThread();
    const original = state.qc.getQueryData(timelineKey);
    vi.mocked(api.deleteComment).mockRejectedValueOnce(new Error("offline"));
    const deletion = useDeleteComment(issueId, target.commentId);
    await expect(deletion.mutateAsync(target)).rejects.toThrow("offline");
    expect(deletion.isDeleting()).toBe(false);
    expect(state.qc.getQueryData(timelineKey)).toEqual(original);
    expect(state.qc.getQueryState(timelineKey)?.isInvalidated).toBe(true);
    await deletion.mutateAsync(target);
    expect(api.deleteComment).toHaveBeenCalledTimes(2);
  });

  it("refetches the owner issue projections because the 204 carries no issue_revision", async () => {
    const issue = { id: issueId, revision: 3 } as Issue;
    const myKey = issueKeys.myList(wsId, "assigned", { assignee_id: "user-1" });
    state.qc.setQueryData<Issue>(issueKeys.detail(wsId, issueId), issue);
    state.qc.setQueryData<Issue[]>(myKey, [issue]);
    state.qc.setQueryData<Issue[]>(issueKeys.list(wsId), [issue]);

    const projectKey = issueKeys.projectList(wsId, "project");
    state.qc.setQueryData(projectKey, [issue]);
    await useDeleteComment(issueId, target.commentId).mutateAsync(target);

    for (const key of [issueKeys.detail(wsId, issueId), myKey, issueKeys.list(wsId), projectKey]) {
      expect(state.qc.getQueryState(key)?.isInvalidated).toBe(true);
    }
  });
});

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("issue status picker writes", () => {
  const detail = issueKeys.detail(wsId, issueId);
  const assigned = myIssueListOptions(wsId, "assigned", { assignee_id: "user" });
  const list = assigned.queryKey;
  const previous = {
    id: issueId, workspace_id: wsId, status: "in_review", status_category: "started", revision: 1,
    assignee_id: "user", assignee_type: "member", creator_id: "user", creator_type: "member",
  } as Issue;
  const done = { ...previous, status: "done", status_category: "done", revision: 2 } as Issue;
  const labels: Label[] = [{
    id: "label", workspace_id: wsId, name: "Review", color: "#123456",
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
  }];

  beforeEach(() => {
    state.wsId = wsId;
    state.reuseObserver = false;
    state.qc = new QueryClient({
      defaultOptions: { mutations: { retry: false }, queries: { retry: false, staleTime: 60_000 } },
    });
    state.qc.mount();
    state.qc.setQueryData(detail, previous);
    state.qc.setQueryData(list, [previous]);
  });

  afterEach(() => {
    state.wsId = wsId;
    onlineManager.setOnline(true);
    state.qc.unmount();
    state.qc.clear();
  });

  it("updates the detail optimistically and uses the server revision without refetching stable lists", async () => {
    const request = deferred();
    vi.mocked(api.updateIssue).mockImplementationOnce(async () => {
      await request.promise;
      return done;
    });
    const pending = useUpdateIssue(issueId).mutateAsync({ status: "done" });
    await vi.waitFor(() => expect(api.updateIssue).toHaveBeenCalledExactlyOnceWith(issueId, { status: "done" }));
    expect(state.qc.getQueryData(detail)).toMatchObject({ status: "done", status_category: "done", revision: 1 });
    request.resolve();
    await pending;
    expect(state.qc.getQueryData(detail)).toEqual(done);
    expect(state.qc.getQueryData(list)).toEqual([done]);
    for (const key of [detail, list]) expect(state.qc.getQueryState(key)?.isInvalidated).toBe(false);
  });

  it("refreshes list membership when a workflow step changes the assignee", async () => {
    vi.mocked(api.updateIssue).mockResolvedValueOnce({ ...done, assignee_id: "other" });
    await useUpdateIssue(issueId).mutateAsync({ status: "done" });
    expect(state.qc.getQueryState(list)?.isInvalidated).toBe(true);
  });

  it("preserves the list already updated by the matching realtime event", async () => {
    vi.mocked(api.updateIssue).mockImplementationOnce(async () => {
      state.qc.setQueryData(detail, done);
      state.qc.setQueryData(list, [done]);
      return done;
    });
    await useUpdateIssue(issueId).mutateAsync({ status: "done" });
    expect(state.qc.getQueryState(list)?.isInvalidated).toBe(false);
    expect(state.qc.getQueryData(list)).toEqual([done]);
  });

  it("keeps labels, reactions and detail-only fields omitted by the write response", async () => {
    const extra = { labels, reactions: [{ emoji: "👍" }], blocking: [{ id: "next" }] };
    state.qc.setQueryData(detail, { ...previous, ...extra });
    state.qc.setQueryData(list, [{ ...previous, labels }]);
    vi.mocked(api.updateIssue).mockResolvedValueOnce(done);
    await useUpdateIssue(issueId).mutateAsync({ status: "done" });
    expect(state.qc.getQueryData(detail)).toEqual({ ...done, ...extra });
    expect(state.qc.getQueryData(list)).toEqual([{ ...done, labels }]);
  });

  it("restores a detached label in a seeded detail cache without an observer", async () => {
    const original = { ...previous, labels };
    state.qc.setQueryData(detail, original);
    vi.mocked(api.detachLabel).mockRejectedValueOnce(new Error("offline"));
    await expect(useDetachLabel(issueId).mutateAsync({ labelId: labels[0].id })).rejects.toThrow("offline");
    expect(state.qc.getQueryData(detail)).toEqual(original);
  });

  it("refetches detail and list after a gap in revisions", async () => {
    vi.mocked(api.updateIssue).mockResolvedValueOnce({ ...done, revision: 4 });
    await useUpdateIssue(issueId).mutateAsync({ status: "done" });
    for (const key of [detail, list]) expect(state.qc.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it.each([true, false])("rolls back a failed status unless a newer event arrived (event=%s)", async (event) => {
    const request = deferred();
    vi.mocked(api.updateIssue).mockImplementationOnce(async () => {
      await request.promise;
      return done;
    });
    const pending = useUpdateIssue(issueId).mutateAsync({ status: "done" });
    await vi.waitFor(() => expect(api.updateIssue).toHaveBeenCalledOnce());
    const newer = { ...previous, status: "cancelled", revision: 3 };
    if (event) state.qc.setQueryData(detail, newer);
    request.reject(new Error("rejected"));
    await expect(pending).rejects.toThrow("rejected");
    expect(state.qc.getQueryData(detail)).toEqual(event ? newer : previous);
    expect(state.qc.getQueryState(detail)?.isInvalidated).toBe(true);
  });

  it("rejects an offline selection resumed in a different workspace", async () => {
    onlineManager.setOnline(false);
    const pending = useUpdateIssue(issueId).mutateAsync({ status: "done" });
    await vi.waitFor(() => expect(state.qc.getQueryData(detail)).toMatchObject({ status: "done" }));
    state.wsId = "other";
    const other = issueKeys.detail(state.wsId, issueId);
    state.qc.setQueryData(other, { ...previous, status: "todo" });
    onlineManager.setOnline(true);
    await expect(pending).rejects.toThrow("Workspace changed");
    expect(api.updateIssue).not.toHaveBeenCalled();
    expect(state.qc.getQueryData(detail)).toEqual(previous);
    expect(state.qc.getQueryState(other)?.isInvalidated).toBe(false);
    expect(state.qc.getQueryData(other)).toMatchObject({ status: "todo" });
  });

  describe("overlapping writes, reads and realtime events", () => {
    let observer: QueryObserver<Issue, Error, Issue, Issue, typeof detail>;
    let stopDetail: () => void;
    let stopAssigned: () => void;

    beforeEach(() => {
      vi.mocked(api.getIssue).mockResolvedValue(done);
      vi.mocked(api.listIssues).mockResolvedValue({ issues: [done], total: 1 });
      observer = new QueryObserver(state.qc, issueDetailOptions(wsId, issueId));
      stopDetail = observer.subscribe(() => {});
      stopAssigned = new QueryObserver(state.qc, assigned).subscribe(() => {});
    });

    afterEach(() => {
      stopAssigned();
      stopDetail();
    });

    async function startWrite(update: ReturnType<typeof useUpdateIssue>, patch: UpdateIssueRequest) {
      const write = Promise.withResolvers<Issue>();
      const started = Promise.withResolvers<void>();
      vi.mocked(api.updateIssue).mockImplementationOnce(() => {
        started.resolve();
        return write.promise;
      });
      const saving = update.mutateAsync(patch);
      await started.promise;
      return { ...write, saving };
    }

    function broadcast(issue: Issue) {
      patchIssueDetail(state.qc, wsId, issue);
      patchMyIssuesList(state.qc, wsId, issue);
      patchIssuesList(state.qc, wsId, issue);
    }

    it.each([false, true])("keeps current detail and flat lists idle on confirmation (event=%s)", async (event) => {
      const workspaceList = issueListOptions(wsId);
      state.qc.setQueryData(workspaceList.queryKey, [previous]);
      const stop = new QueryObserver(state.qc, workspaceList).subscribe(() => {});
      try {
        const write = await startWrite(useUpdateIssue(issueId), { status: "done" });
        if (event) broadcast(done);
        write.resolve(done);
        await write.saving;
        expect(state.qc.getQueryData(detail)).toEqual(done);
        expect(state.qc.getQueryData(list)).toEqual([done]);
        expect(state.qc.getQueryData(workspaceList.queryKey)).toEqual([done]);
        expect(api.getIssue).not.toHaveBeenCalled();
        expect(api.listIssues).not.toHaveBeenCalled();
      } finally {
        stop();
      }
    });

    it.each(["before", "after"])("keeps a reopening when an old pull finishes %s the PUT reply", async (order) => {
      const reopened: Issue = { ...previous, status: "in_progress", revision: 3 };
      const write = await startWrite(useUpdateIssue(issueId), { status: "done" });
      const stale = Promise.withResolvers<Issue>();
      vi.mocked(api.getIssue).mockReturnValueOnce(stale.promise).mockResolvedValue(reopened);
      vi.mocked(api.listIssues).mockResolvedValue({ issues: [reopened], total: 1 });
      const refreshing = observer.refetch();
      expect(api.getIssue).toHaveBeenCalledOnce();
      broadcast(done);
      broadcast(reopened);
      const latest = state.qc.getQueryData(detail);
      expect(latest).toEqual(reopened);

      async function finishPull() {
        stale.resolve(previous);
        await refreshing;
        expect(state.qc.getQueryData(detail)).toBe(latest);
      }

      if (order === "before") await finishPull();
      write.resolve(done);
      await write.saving;
      if (order === "after") await finishPull();
      await vi.waitFor(() => expect(state.qc.isFetching()).toBe(0));
      expect(state.qc.getQueryData(detail)).toEqual(reopened);
      expect(state.qc.getQueryData(list)).toEqual([reopened]);
    });

    it("accepts detail fields at the broadcast revision and reuses unchanged data", async () => {
      broadcast(done);
      const enriched = { ...done, labels, blocking: [] };
      vi.mocked(api.getIssue).mockResolvedValue(enriched);
      await observer.refetch();
      const cached = state.qc.getQueryData(detail);
      expect(cached).toEqual(enriched);
      vi.mocked(api.getIssue).mockResolvedValue(structuredClone(enriched));
      await observer.refetch();
      expect(state.qc.getQueryData(detail)).toBe(cached);
    });

    it("replaces a pull-to-refresh read that predates the confirmed status", async () => {
      const write = await startWrite(useUpdateIssue(issueId), { status: "done" });
      const stale = Promise.withResolvers<Issue>();
      vi.mocked(api.getIssue).mockReturnValueOnce(stale.promise);
      const refreshing = observer.refetch();
      expect(api.getIssue).toHaveBeenCalledOnce();
      patchIssueDetail(state.qc, wsId, done);
      write.resolve(done);
      await write.saving;
      expect(state.qc.getQueryData(detail)).toEqual(done);
      stale.resolve(previous);
      await refreshing;
      expect(vi.mocked(api.getIssue).mock.calls[0][1]?.signal?.aborted).toBe(true);
      await vi.waitFor(() => expect(api.getIssue).toHaveBeenCalledTimes(2));
      expect(state.qc.getQueryData(detail)).toEqual(done);
      expect(state.qc.getQueryData(list)).toEqual([done]);
      expect(api.listIssues).not.toHaveBeenCalled();
    });

    it.each([false, true])("refreshes an invalidated detail on confirmation (event=%s)", async (event) => {
      const write = await startWrite(useUpdateIssue(issueId), { status: "done" });
      if (event) patchIssueDetail(state.qc, wsId, done);
      await state.qc.invalidateQueries({ queryKey: detail, refetchType: "none" });
      write.resolve(done);
      await write.saving;
      await vi.waitFor(() => expect(api.getIssue).toHaveBeenCalledOnce());
      expect(api.listIssues).not.toHaveBeenCalled();
    });

    it("rolls back the status and keeps new labels when both the write and refresh fail", async () => {
      const write = await startWrite(useUpdateIssue(issueId), { status: "done" });
      const refresh = Promise.withResolvers<Issue>();
      vi.mocked(api.getIssue).mockReturnValueOnce(refresh.promise);
      patchIssueLabels(state.qc, wsId, issueId, labels, 2);
      expect(state.qc.getQueryData(detail)).toMatchObject({ status: "done", labels });
      onlineManager.setOnline(false);
      refresh.reject(new Error("offline"));
      write.reject(new Error("offline"));
      await expect(write.saving).rejects.toThrow("offline");
      expect(state.qc.getQueryData(detail)).toEqual({ ...previous, labels });
    });

    function useLabelWrite(action: "attach" | "detach", label = labels[0]) {
      const attach = useAttachLabel(issueId);
      const detach = useDetachLabel(issueId);
      const write = Promise.withResolvers<Awaited<ReturnType<typeof api.attachLabel>>>();
      const started = Promise.withResolvers<void>();
      const request = action === "attach" ? api.attachLabel : api.detachLabel;
      vi.mocked(request).mockImplementationOnce(() => {
        started.resolve();
        return write.promise;
      });
      const saving = action === "attach"
        ? attach.mutateAsync({ label })
        : detach.mutateAsync({ labelId: label.id });
      return {
        started: started.promise,
        async fail() {
          write.reject(new Error("offline"));
          await expect(saving).rejects.toThrow("offline");
        },
      };
    }

    it.each(["attach", "detach"] as const)("keeps a rolled-back status when label %s also fails", async (action) => {
      const original = action === "attach" ? previous : { ...previous, labels };
      state.qc.setQueryData(detail, original);
      const write = await startWrite(useUpdateIssue(issueId), { status: "done" });
      const label = useLabelWrite(action);
      await label.started;
      const optimistic = action === "attach" ? labels : [];
      expect(state.qc.getQueryData(detail)).toMatchObject({ status: "done", labels: optimistic });
      onlineManager.setOnline(false);
      write.reject(new Error("offline"));
      await expect(write.saving).rejects.toThrow("offline");
      expect(state.qc.getQueryData(detail)).toEqual({ ...previous, labels: optimistic });
      await label.fail();
      expect(state.qc.getQueryData(detail)).toEqual(original);
    });

    it("undoes just the failed label while keeping a newer status and another local label", async () => {
      const other = { ...labels[0], id: "other" };
      const first = useLabelWrite("attach");
      await first.started;
      const second = useLabelWrite("attach", other);
      await second.started;
      broadcast(done);
      onlineManager.setOnline(false);
      await first.fail();
      expect(state.qc.getQueryData(detail)).toEqual({ ...done, labels: [other] });
      await second.fail();
      expect(state.qc.getQueryData(detail)).toEqual(done);
    });

    it.each(["attach", "detach"] as const)("keeps a matching server label snapshot after %s fails", async (action) => {
      if (action === "detach") state.qc.setQueryData(detail, { ...previous, labels });
      const label = useLabelWrite(action);
      await label.started;
      onlineManager.setOnline(false);
      const confirmed = action === "attach" ? structuredClone(labels) : [];
      patchIssueLabels(state.qc, wsId, issueId, confirmed, 2);
      await label.fail();
      expect(state.qc.getQueryData(detail)).toEqual({ ...previous, labels: confirmed });
    });

    it("retains a newer authoritative revision even when it has the same status", async () => {
      const write = await startWrite(useUpdateIssue(issueId), { status: "done" });
      patchIssueDetail(state.qc, wsId, done);
      onlineManager.setOnline(false);
      write.reject(new Error("offline"));
      await expect(write.saving).rejects.toThrow("offline");
      expect(state.qc.getQueryData(detail)).toEqual(done);
    });

    it("restores a custom status independently of a concurrent priority edit", async () => {
      const custom = { ...previous, status: "qa_review", status_name: "QA review" };
      state.qc.setQueryData(detail, custom);
      const status = await startWrite(useUpdateIssue(issueId), { status: "done" });
      const priority = await startWrite(useUpdateIssue(issueId), { priority: "high" });
      onlineManager.setOnline(false);
      status.reject(new Error("offline"));
      await expect(status.saving).rejects.toThrow("offline");
      expect(state.qc.getQueryData(detail)).toEqual({ ...custom, priority: "high" });
      priority.reject(new Error("offline"));
      await expect(priority.saving).rejects.toThrow("offline");
      expect(state.qc.getQueryData(detail)).toEqual(custom);
    });

    it.each(["older", "newer"])("unwinds two failed selections when the %s one fails first", async (order) => {
      const older = await startWrite(useUpdateIssue(issueId), { status: "done" });
      const newer = await startWrite(useUpdateIssue(issueId), { status: "cancelled" });
      const [first, last] = order === "older" ? [older, newer] : [newer, older];
      onlineManager.setOnline(false);
      first.reject(new Error("offline"));
      await expect(first.saving).rejects.toThrow("offline");
      expect(state.qc.getQueryData(detail)).toMatchObject(order === "older"
        ? { status: "cancelled", status_category: "closed" }
        : { status: "done", status_category: "done" });
      last.reject(new Error("offline"));
      await expect(last.saving).rejects.toThrow("offline");
      expect(state.qc.getQueryData(detail)).toEqual(previous);
    });

    it("keeps a later selection of the same status while the earlier request fails", async () => {
      const older = await startWrite(useUpdateIssue(issueId), { status: "done" });
      const newer = await startWrite(useUpdateIssue(issueId), { status: "done" });
      vi.mocked(api.getIssue).mockResolvedValue(previous);
      older.reject(new Error("rejected"));
      await expect(older.saving).rejects.toThrow("rejected");
      expect(state.qc.getQueryData(detail)).toMatchObject({ status: "done", revision: 1 });
      expect(api.getIssue).not.toHaveBeenCalled();
      newer.resolve(done);
      await newer.saving;
      expect(state.qc.getQueryData(detail)).toEqual(done);
    });

    it("replaces a pending first load of My Issues created by me without refreshing Assigned", async () => {
      const created = myIssueListOptions(wsId, "created", { created_by_user_id: "user" });
      const firstPage = Promise.withResolvers<Awaited<ReturnType<typeof api.listIssues>>>();
      vi.mocked(api.listIssues).mockReturnValueOnce(firstPage.promise);
      const myIssues = new QueryObserver(state.qc, created);
      const stop = myIssues.subscribe(() => {});
      try {
        await vi.waitFor(() => expect(api.listIssues).toHaveBeenCalledOnce());
        vi.mocked(api.updateIssue).mockResolvedValueOnce(done);
        await useUpdateIssue(issueId).mutateAsync({ status: "done" });
        firstPage.resolve({ issues: [previous], total: 1 });
        await vi.waitFor(() => expect(myIssues.getCurrentResult().fetchStatus).toBe("idle"));
        expect(state.qc.getQueryData(detail)).toEqual(done);
        expect(state.qc.getQueryData(created.queryKey)).toEqual([done]);
        expect(state.qc.getQueryData(list)).toEqual([done]);
        expect(api.listIssues).toHaveBeenCalledTimes(2);
        expect(api.getIssue).not.toHaveBeenCalled();
      } finally {
        stop();
      }
    });
  });
});

describe("useUpdateIssue blocker references", () => {
  it("keeps reference objects while blocker IDs are submitted and accepts the server result", async () => {
    state.wsId = wsId;
    state.reuseObserver = false;
    state.qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const key = issueKeys.detail(wsId, issueId);
    const blocker = { id: "blocker-1", identifier: "TEST-1", title: "Prerequisite", status: "todo", via: "manual", closed: false };
    const previous = { id: issueId, revision: 1, title: "Before", blocked_by: [blocker], blocked_count: 1 } as Issue;
    const server = { ...previous, revision: 2, title: "After", blocked_by: [], blocked_count: 0 };
    state.qc.setQueryData(key, previous);
    const request = deferred();
    vi.mocked(api.updateIssue).mockImplementationOnce(async () => {
      await request.promise;
      return server;
    });
    const patch = { title: "After", blocked_by: ["blocker-2"], remove_blocked_by: ["blocker-1"] };
    const mutation = useUpdateIssue(issueId).mutateAsync(patch);
    await vi.waitFor(() => expect(api.updateIssue).toHaveBeenCalledWith(issueId, patch));
    expect(state.qc.getQueryData<Issue>(key)).toMatchObject({ title: "After", blocked_by: [blocker], blocked_count: 1 });
    expect(state.qc.getQueryData<Issue>(key)).not.toHaveProperty("remove_blocked_by");
    request.resolve();
    await mutation;
    expect(state.qc.getQueryData<Issue>(key)).toEqual(server);
    state.qc.clear();
  });
});

const activeKey = issueKeys.activeTasks(wsId, issueId);
const tasksKey = issueKeys.tasks(wsId, issueId);
const run = { id: "task-1", status: "running" } as AgentTask;
const otherRun = { id: "task-2", status: "queued" } as AgentTask;

describe("useCancelTask", () => {
  beforeEach(() => {
    onlineManager.setOnline(true);
    state.wsId = wsId;
    state.reuseObserver = false;
    state.qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    state.qc.mount();
    state.qc.setQueryData(activeKey, [run, otherRun]);
    state.qc.setQueryData(tasksKey, [run, otherRun]);
    vi.mocked(api.cancelTaskById).mockReset();
  });

  afterEach(() => {
    onlineManager.setOnline(true);
    state.qc.unmount();
    state.qc.clear();
    state.reuseObserver = false;
    state.wsId = wsId;
  });

  it("keeps the run visible while the API is pending and refreshes both lists after acknowledgement", async () => {
    const request = deferred();
    vi.mocked(api.cancelTaskById).mockReturnValue(request.promise);
    const pending = useCancelTask(issueId).mutateAsync(run.id);
    await vi.waitFor(() => expect(api.cancelTaskById).toHaveBeenCalledWith(run.id));
    const visibleBeforeAcknowledgement = state.qc.getQueryData(activeKey);
    expect(state.result().isPending).toBe(true);
    request.resolve();
    await pending;

    expect(visibleBeforeAcknowledgement).toEqual([run, otherRun]);
    // The cached list changes only when an authoritative refetch/WS update arrives.
    expect(state.qc.getQueryData(activeKey)).toEqual([run, otherRun]);
    expect(state.result().isSuccess).toBe(true);
    expect(state.qc.getQueryState(activeKey)?.isInvalidated).toBe(true);
    expect(state.qc.getQueryState(tasksKey)?.isInvalidated).toBe(true);
  });

  it("exposes rejection without rolling a newer authoritative cache update back", async () => {
    const request = deferred();
    vi.mocked(api.cancelTaskById).mockReturnValue(request.promise);
    const pending = useCancelTask(issueId).mutateAsync(run.id);
    const rejected = expect(pending).rejects.toThrow("Stop rejected");
    await vi.waitFor(() => expect(api.cancelTaskById).toHaveBeenCalledOnce());
    // Another run completes while this request is in flight.
    state.qc.setQueryData(activeKey, [run]);
    request.reject(new Error("Stop rejected"));
    await rejected;

    expect(state.result().isError).toBe(true);
    expect(state.qc.getQueryData(activeKey)).toEqual([run]);
    expect(state.qc.getQueryState(activeKey)?.isInvalidated).toBe(true);
    expect(state.qc.getQueryState(tasksKey)?.isInvalidated).toBe(true);
  });

  it("keeps offline-paused runs visible before any request and resumes on reconnect", async () => {
    onlineManager.setOnline(false);
    vi.mocked(api.cancelTaskById).mockResolvedValue(undefined);
    const pending = useCancelTask(issueId).mutateAsync(run.id);
    await vi.waitFor(() => expect(state.result().isPaused).toBe(true));
    // Let async onMutate finish even though the mutation is already paused.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const visibleWhileOffline = state.qc.getQueryData(activeKey);
    expect(api.cancelTaskById).not.toHaveBeenCalled();
    onlineManager.setOnline(true);
    await pending;

    expect(visibleWhileOffline).toEqual([run, otherRun]);
    expect(api.cancelTaskById).toHaveBeenCalledExactlyOnceWith(run.id);
    expect(state.result().isSuccess).toBe(true);
  });

  it("invalidates only the originating workspace and issue after a workspace switch", async () => {
    const otherWorkspace = issueKeys.activeTasks("workspace-2", issueId);
    const otherIssue = issueKeys.activeTasks(wsId, "issue-2");
    state.qc.setQueryData(otherWorkspace, [otherRun]);
    state.qc.setQueryData(otherIssue, [otherRun]);
    const request = deferred();
    vi.mocked(api.cancelTaskById).mockReturnValue(request.promise);
    const pending = useCancelTask(issueId).mutateAsync(run.id);
    await vi.waitFor(() => expect(api.cancelTaskById).toHaveBeenCalledOnce());
    state.wsId = "workspace-2";
    // A real mounted hook updates its pending mutation options on rerender.
    state.reuseObserver = true;
    useCancelTask(issueId);
    request.resolve();
    await pending;

    expect(state.qc.getQueryState(activeKey)?.isInvalidated).toBe(true);
    for (const key of [otherWorkspace, otherIssue]) {
      expect(state.qc.getQueryData(key)).toEqual([otherRun]);
      expect(state.qc.getQueryState(key)?.isInvalidated).toBe(false);
    }
  });
});

describe("useDeleteIssue", () => {
  const listKey = issueKeys.list(wsId);
  const assignedKey = issueKeys.myList(wsId, "assigned", { assignee_id: "user-1" });
  const createdKey = issueKeys.myList(wsId, "created", { creator_id: "user-1" });
  const detailKey = issueKeys.detail(wsId, issueId);
  const issue = { id: issueId, title: "Keep until deleted" } as Issue;
  const other = { id: "issue-2" } as Issue;

  beforeEach(() => {
    state.qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    vi.mocked(api.deleteIssue).mockReset();
    for (const key of [listKey, assignedKey, createdKey]) {
      state.qc.setQueryData<Issue[]>(key, [issue, other]);
    }
    state.qc.setQueryData(detailKey, issue);
    state.qc.setQueryData(timelineKey, [comment("comment-1")]);
    state.qc.setQueryData(issueKeys.activeTasks(wsId, issueId), [{ id: "run-1" }]);
    state.qc.setQueryData(issueKeys.tasks(wsId, issueId), [{ id: "run-1" }]);
    state.qc.setQueryData(issueKeys.list("other-workspace"), [issue]);
  });

  it("keeps lists and details while pending, then clears them only after success", async () => {
    let resolveDelete!: () => void;
    vi.mocked(api.deleteIssue).mockReturnValueOnce(new Promise<void>((resolve) => { resolveDelete = resolve; }));
    const pending = useDeleteIssue().mutateAsync(issueId);
    await vi.waitFor(() => expect(api.deleteIssue).toHaveBeenCalledWith(issueId));
    for (const key of [listKey, assignedKey, createdKey]) {
      expect(state.qc.getQueryData(key)).toEqual([issue, other]);
    }
    expect(state.qc.getQueryData(detailKey)).toEqual(issue);
    resolveDelete();
    await pending;
    for (const key of [listKey, assignedKey, createdKey]) {
      expect(state.qc.getQueryData(key)).toEqual([other]);
    }
    for (const key of [detailKey, timelineKey, issueKeys.activeTasks(wsId, issueId), issueKeys.tasks(wsId, issueId)]) {
      expect(state.qc.getQueryState(key)).toBeUndefined();
    }
    expect(state.qc.getQueryData(issueKeys.list("other-workspace"))).toEqual([issue]);
  });

  it.each([403, 500])("keeps all issue caches intact when deletion fails with %s", async (status) => {
    const error = Object.assign(new Error("Delete rejected"), { status });
    vi.mocked(api.deleteIssue).mockRejectedValueOnce(error);
    await expect(useDeleteIssue().mutateAsync(issueId)).rejects.toBe(error);
    for (const key of [listKey, assignedKey, createdKey]) {
      expect(state.qc.getQueryData(key)).toEqual([issue, other]);
      expect(state.qc.getQueryState(key)?.isInvalidated).toBe(false);
    }
    expect(state.qc.getQueryData(detailKey)).toEqual(issue);
    expect(state.qc.getQueryData(timelineKey)).toEqual([comment("comment-1")]);
    expect(state.qc.getQueryData(issueKeys.activeTasks(wsId, issueId))).toEqual([{ id: "run-1" }]);
    expect(state.qc.getQueryData(issueKeys.tasks(wsId, issueId))).toEqual([{ id: "run-1" }]);
  });
});
