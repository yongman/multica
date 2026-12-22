// @vitest-environment node
import { QueryClient, QueryObserver, type QueryKey } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { agentListOptions } from "@/data/queries/agents";
import { chatKeys } from "@/data/queries/chat";
import { projectKeys } from "@/data/queries/projects";
import { EMPTY_PROJECT } from "@/data/schemas";
import { projectChatScope } from "@/lib/project-chat";
import type { WSSubscriptionSetup } from "@/lib/use-ws-subscriptions";
import { useProjectLeadRealtime } from "./use-project-lead-realtime";
import { useProjectRealtime } from "./use-project-realtime";
import { useProjectsRealtime } from "./use-projects-realtime";
import type { WSClient } from "./ws-client";

const state = vi.hoisted(() => ({
  qc: undefined as unknown as QueryClient,
  setup: undefined as WSSubscriptionSetup | undefined,
}));
vi.mock("@/data/api", () => ({ api: {} }));
vi.mock("@tanstack/react-query", async (original) => ({
  ...await original<typeof import("@tanstack/react-query")>(), useQueryClient: () => state.qc,
}));
vi.mock("@/lib/use-ws-subscriptions", () => ({
  useWSSubscriptions: (setup: WSSubscriptionSetup) => { state.setup = setup; },
}));

const project = { ...EMPTY_PROJECT, id: "project", workspace_id: "workspace" };
const list = projectKeys.list("workspace");
const detail = projectKeys.detail("workspace", "project");
const other = projectKeys.detail("workspace", "other");

function subscriptions(mount: () => void) {
  const handlers = new Map<string, (payload: unknown) => void>();
  mount();
  state.setup!({
    on: (name: string, handler: (payload: unknown) => void) => {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    onReconnect: () => () => {},
  } as unknown as WSClient, "workspace");
  return handlers;
}

beforeEach(() => {
  state.qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  state.qc.setQueryData(list, [project]);
  state.qc.setQueryData(detail, project);
  state.qc.setQueryData(other, { ...project, id: "other" });
});
afterEach(() => state.qc.clear());

it("backfills the list and only the active project once per send and check-in", async () => {
  const global = subscriptions(useProjectsRealtime).get("project:updated")!;
  const screen = subscriptions(() => useProjectRealtime("project")).get("project:updated")!;
  const otherScreen = subscriptions(() => useProjectRealtime("other")).get("project:updated")!;
  let updated = project;
  const fetchList = vi.fn(async () => [updated]);
  const fetchDetail = vi.fn(async () => updated);
  const observe = (queryKey: QueryKey, queryFn: () => Promise<unknown>) =>
    new QueryObserver(state.qc, { queryKey, queryFn }).subscribe(() => {});
  const stopList = observe(list, fetchList);
  const stopDetail = observe(detail, fetchDetail);
  for (const title of ["sent", "checked in"]) {
    updated = { ...project, title };
    for (const handler of [global, screen, otherScreen]) handler({ project_id: project.id });
    await vi.waitFor(() => {
      expect(state.qc.getQueryData(list)).toEqual([updated]);
      expect(state.qc.getQueryData(detail)).toEqual(updated);
    });
    expect(state.qc.getQueryState(other)?.isInvalidated).toBe(false);
  }
  expect(fetchList).toHaveBeenCalledTimes(2);
  expect(fetchDetail).toHaveBeenCalledTimes(2);
  stopList();
  stopDetail();
});

it.each(["workspace", "detail"])("handles both project frame formats in the %s subscription alone", async (source) => {
  const update = subscriptions(source === "workspace" ? useProjectsRealtime : () => useProjectRealtime("project"))
    .get("project:updated")!;
  const changed = { ...project, title: "changed" };
  update({ project: changed });
  expect(state.qc.getQueryData(detail)).toEqual(changed);
  if (source === "workspace") expect(state.qc.getQueryData(list)).toEqual([changed]);
  update({ project_id: "other" });
  await new Promise((done) => setTimeout(done, 0));
  expect(state.qc.getQueryState(detail)?.isInvalidated).toBe(false);
  expect(state.qc.getQueryState(other)?.isInvalidated).toBe(source === "workspace");
  update({ project_id: project.id });
  await vi.waitFor(() => expect(state.qc.getQueryState(detail)?.isInvalidated).toBe(true));
});

it.each(["full", "skills"])("refreshes just the matching Lead session on a %s agent status", async (format) => {
  const binding = {
    workspaceId: "workspace", projectId: "project", userId: "owner", role: "member" as const,
    agentId: "lead", sessionId: "session",
  };
  const session = chatKeys.projectSession(projectChatScope(binding));
  const agents = agentListOptions("workspace", { includeArchived: true }).queryKey;
  state.qc.setQueryData(session, { id: "session" });
  state.qc.setQueryData(agents, []);
  const update = subscriptions(() => useProjectLeadRealtime(binding)).get("agent:status")!;
  const frame = (id: string) => format === "full" ? { agent: { id } } : { agent_id: id, skills: [] };
  update(frame("other"));
  await new Promise((done) => setTimeout(done, 0));
  for (const key of [session, agents]) expect(state.qc.getQueryState(key)?.isInvalidated).toBe(false);
  update(frame("lead"));
  await vi.waitFor(() => {
    for (const key of [session, agents]) expect(state.qc.getQueryState(key)?.isInvalidated).toBe(true);
  });
});
