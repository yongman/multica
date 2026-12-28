import { queryOptions, useQueryClient } from "@tanstack/react-query";
import type { ZodType } from "zod";
import {
  AutopilotRunSchema,
  SearchIssuesResponseSchema,
  WebhookDeliveryResponseSchema,
} from "@multica/core/api/schemas";
import { api } from "@/data/api";
import { routinePath, routineSchema, type Routine } from "@/data/automation";
import { assertCurrentSession, currentSessionEpoch } from "@/data/session-epoch";
import { useSessionMutation } from "@/data/use-session-mutation";
import { useWorkspaceStore } from "@/data/workspace-store";
import { createRequestId } from "@/lib/request-id";
import { projectKeys } from "./projects";
import { workspaceListOptions } from "./workspaces";
import { issueKeys } from "./issue-keys";
import { fetchIssuePage } from "./all-issues";

export const automationKeys = (ws: string) => ["automation", ws] as const;
export function automationOptions<T>(ws: string, path: string, schema: ZodType<T>) {
  return queryOptions({
    queryKey: [...automationKeys(ws), path],
    queryFn: ({ signal }) => api.automationData(ws, path, schema, signal),
    retry: false,
    refetchInterval: 30_000,
  });
}

export function wakeupIssueSearchOptions(ws: string, search: string) {
  const params = new URLSearchParams({ q: search, include_closed: "false", limit: "20" });
  const path = `/api/issues/search?${params}`;
  return queryOptions({
    queryKey: [...automationKeys(ws), path],
    queryFn: ({ client, signal }) => fetchIssuePage(client, ws, signal, () =>
      api.automationData(ws, path, SearchIssuesResponseSchema, signal)),
    enabled: !!search,
    retry: false,
    refetchInterval: false,
  });
}

export function assertAutomationContext(ws: string, epoch: number) {
  assertCurrentSession(epoch);
  if (useWorkspaceStore.getState().currentWorkspaceId !== ws) throw new Error("Workspace changed");
}

export function createRoutine(ws: string, body: object) {
  return api.automationData(ws, "/api/autopilots", routineSchema, undefined, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function runRoutine(ws: string, id: string, key: string) {
  return api.automationData(ws, `${routinePath(id)}/trigger`, AutopilotRunSchema, undefined, {
    method: "POST",
    headers: { "Idempotency-Key": key },
  });
}

export function replayDelivery(ws: string, path: string) {
  return api.automationData(ws, `${path}/replay`, WebhookDeliveryResponseSchema, undefined, {
    method: "POST",
    headers: { "Idempotency-Key": createRequestId() },
  });
}

export async function batchRoutines(ws: string, selected: Routine[], status: "active" | "paused" | "delete") {
  return batchUpdate(
    ws,
    selected.filter((row) => row.can_write !== false && row.status !== status),
    (routine) =>
      status === "delete"
        ? api.automationWrite(ws, routinePath(routine.id), "DELETE")
        : api.automationWrite(ws, routinePath(routine.id), "PATCH", { status }),
  );
}

export async function batchUpdate<T extends { id: string }>(
  ws: string,
  selected: T[],
  update: (row: T) => Promise<void>,
) {
  const epoch = currentSessionEpoch();
  const failed: string[] = [];
  for (const row of selected) {
    assertAutomationContext(ws, epoch);
    try {
      await update(row);
    } catch {
      failed.push(row.id);
    }
  }
  return failed;
}

export type RelatedData = "projects" | "issues" | "workspaces";
// A paused mutation may resume after its observer has rendered a different
// selection. Capture the operation and its workspace at confirmation time.
type AutomationOperation<T> = {
  ws: string;
  action: () => Promise<T>;
  related?: RelatedData;
};

export function useAutomationMutation<T>() {
  const qc = useQueryClient();
  return useSessionMutation<T, Error, AutomationOperation<T>>({
    mutationFn: async ({ ws, action }) => {
      if (useWorkspaceStore.getState().currentWorkspaceId !== ws) throw new Error("Workspace changed");
      return action();
    },
    retry: false,
    onSettled: (_result, _error, { ws, related }) => {
      void qc.invalidateQueries({ queryKey: automationKeys(ws) });
      if (related === "projects") void qc.invalidateQueries({ queryKey: projectKeys.all(ws) });
      if (related === "issues") void qc.invalidateQueries({ queryKey: issueKeys.all(ws) });
      if (related === "workspaces") void qc.invalidateQueries({ queryKey: workspaceListOptions().queryKey });
    },
  });
}
