import { currentSessionEpoch } from "@/data/session-epoch";
import { useState } from "react";
import { Alert, Pressable } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { router, useLocalSearchParams } from "expo-router";
import {
  ChatWakeupListSchema,
  WorkspaceSystemWakeupSchema,
  WorkspaceWakeupPageSchema,
} from "@multica/core/api/schemas";
import type { z } from "zod";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { api } from "@/data/api";
import {
  chatProjectSchema,
  followupRun,
  matchesChat,
  quietHoursSchema,
  validQuietHours,
  type QuietHours,
} from "@/data/automation";
import { CreateFollowup, EditInstruction } from "./wakeup-editor";
import { assertAutomationContext, automationOptions, batchUpdate } from "@/data/queries/automation";
import { workspaceListOptions } from "@/data/queries/workspaces";
import { useChatSessionPickerStore } from "@/data/stores/chat-session-picker-store";
import { useT } from "@/lib/i18n";
import { runTranscriptRoute } from "@/lib/run-transcript";
import {
  Action,
  Actions,
  canShowAutomationData,
  Card,
  Choices,
  Field,
  localTime,
  Options,
  Pager,
  QueryState,
  QuietEditor,
} from "./controls";

type Wakeup = z.infer<typeof WorkspaceWakeupPageSchema>["items"][number];
const defaults = WorkspaceSystemWakeupSchema.array();

export function Defaults({ ws, admin }: { ws: string; admin: boolean }) {
  const { t } = useT("automation");
  const rules = useQuery(automationOptions(ws, "/api/system-wakeups", defaults));
  const rule = rules.data?.find((item) => item.rule === "child_done");
  const workspaces = useQuery(workspaceListOptions());
  const workspace = workspaces.data?.find((item) => item.id === ws);
  const parsed = quietHoursSchema.safeParse(workspace?.settings?.automation_quiet_hours);
  const [quiet, setQuiet] = useState<QuietHours | null>();
  const [instruction, setInstruction] = useState<string>();
  return (
    <>
      {!admin && <Text>{t("readonly")}</Text>}
      <QueryState query={workspaces} />
      {workspace && (
        <Card>
          {admin ? (
            <>
              <QuietEditor
                workspace
                value={quiet === undefined ? (parsed.data ?? null) : quiet}
                onChange={setQuiet}
              />
              <Action
                ws={ws}
                related="workspaces"
                label={t("save")}
                disabled={!quiet || !validQuietHours(quiet)}
                action={async () => {
                  const epoch = currentSessionEpoch();
                  const fresh = (await api.listWorkspaces()).find((item) => item.id === ws);
                  assertAutomationContext(ws, epoch);
                  if (!fresh) throw new Error(t("denied"));
                  await api.automationWrite(ws, `/api/workspaces/${ws}`, "PATCH", {
                    settings: { ...fresh.settings, automation_quiet_hours: quiet },
                  });
                }}
                onSuccess={() => Alert.alert(t("saved"))}
              />
            </>
          ) : (
            <Text>
              {t("quiet")} ·{" "}
              {parsed.data?.enabled
                ? `${parsed.data.start} – ${parsed.data.end} ${parsed.data.timezone}`
                : t("off")}
            </Text>
          )}
        </Card>
      )}
      <QueryState query={rules} />
      {rule && (
        <Card>
          <Text className="font-semibold">
            {t("child_done")} · {t(rule.enabled ? "active" : "disabled")}
          </Text>
          {admin ? (
            <>
              <Action
                ws={ws}
                label={t(rule.enabled ? "disable" : "enable")}
                action={() =>
                  api.automationWrite(ws, "/api/system-wakeups/child_done", "PUT", { enabled: !rule.enabled })
                }
              />
              <Field
                multiline
                label={t("instruction")}
                value={instruction ?? rule.instruction}
                onChange={setInstruction}
              />
              <Actions>
                <Button size="sm" variant="outline" onPress={() => setInstruction(rule.builtin_instruction)}>
                  <Text>{t("reset")}</Text>
                </Button>
                <Action
                  ws={ws}
                  label={t("save")}
                  disabled={instruction === undefined || instruction.trim() === rule.instruction}
                  action={() =>
                    api.automationWrite(ws, "/api/system-wakeups/child_done", "PUT", {
                      instruction: instruction?.trim(),
                    })
                  }
                  onSuccess={() => Alert.alert(t("saved"))}
                />
              </Actions>
            </>
          ) : (
            <Text selectable>{rule.instruction || rule.builtin_instruction}</Text>
          )}
        </Card>
      )}
    </>
  );
}

type Undo = { title: string; restore: () => Promise<void> };

export function Followups({ ws }: { ws: string }) {
  const { t } = useT("automation");
  const { workspace } = useLocalSearchParams<{ workspace: string }>();
  const [undo, setUndo] = useState<Undo>();
  const [filtering, setFiltering] = useState(false);
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [page, setPage] = useState(0);
  const [filters, setFilters] = useState({ scope: "active", source: "", kind: "all", agent_id: "" });
  function update(values: Partial<typeof filters>) {
    setPage(0);
    setSelected([]);
    setFilters({ ...filters, ...values });
  }
  const params = new URLSearchParams({ ...filters, offset: String(page * 20), limit: "20" });
  const issues = useQuery(automationOptions(ws, `/api/issue-wakeups?${params}`, WorkspaceWakeupPageSchema));
  const chats = useQuery(automationOptions(ws, "/api/chat/my-wakeups", ChatWakeupListSchema));
  const rows =
    chats.data
      ?.filter((row) => matchesChat(row, filters))
      .sort((a, b) => Date.parse(b.ended_at ?? b.updated_at) - Date.parse(a.ended_at ?? a.updated_at)) ?? [];
  // A failed background refresh retains cached rules. Keep their keyed
  // editors mounted until a successful removal or an access denial.
  const feed = canShowAutomationData(issues.error) ? issues.data : undefined;
  const selectable = (feed?.items ?? []).filter(
    (row) => row.can_manage && row.enabled && row.source !== "system",
  );
  const batch = selectable.filter((row) => selected.includes(row.id));
  const agents = new Map(feed?.agents.map((agent) => [agent.id, agent.name]));
  for (const row of chats.data ?? [])
    if (row.agent_id && !agents.has(row.agent_id)) agents.set(row.agent_id, row.agent_id);
  return (
    <>
      <Actions>
        {!creating && (
          <Button size="sm" onPress={() => setCreating(true)}>
            <Text>{t("newFollowup")}</Text>
          </Button>
        )}
        <Button size="sm" variant="outline" onPress={() => setFiltering(!filtering)}>
          <Text>
            {t("filter")} · {t(filters.scope)}
          </Text>
        </Button>
      </Actions>
      {creating && (
        <Card>
          <CreateFollowup
            ws={ws}
            onCancel={() => setCreating(false)}
            onCreated={() => {
              setCreating(false);
              update({ scope: "active", kind: "all", source: "", agent_id: "" });
              Alert.alert(t("saved"));
            }}
          />
        </Card>
      )}
      {undo && (
        <Card>
          <Text>
            {t("cancelled")} · {undo.title}
          </Text>
          <Action ws={ws} label={t("undo")} action={undo.restore} onSuccess={() => setUndo(undefined)} />
        </Card>
      )}
      {filtering && (
        <Card>
          <Options
            selected={filters.scope}
            values={["active", "paused", "disabled", "ended", "all"]}
            onSelect={(scope) => update({ scope })}
          />
          <Options
            selected={filters.kind}
            values={["all", "event", "at", "recurring"]}
            onSelect={(kind) => update({ kind })}
          />
          <Options
            selected={filters.source || "all"}
            values={["all", "member", "agent", "system"]}
            onSelect={(source) => update({ source: source === "all" ? "" : source })}
          />
          {!!agents.size && (
            <Choices
              options={[["", t("allAgents")], ...agents.entries()]}
              selected={filters.agent_id}
              onSelect={(agent_id) => update({ agent_id })}
            />
          )}
          <Button
            size="sm"
            variant="outline"
            onPress={() => update({ scope: "active", kind: "all", source: "", agent_id: "" })}
          >
            <Text>{t("reset")}</Text>
          </Button>
        </Card>
      )}
      {!!batch.length && (
        <Action
          ws={ws}
          label={`${t("disable")} (${batch.length})`}
          confirm={batch.map((row) => row.issue_identifier).join(", ")}
          action={() =>
            batchUpdate(ws, batch, (row) =>
              api.automationWrite(
                ws,
                `/api/issues/${encodeURIComponent(row.issue_id)}/wakeups/${encodeURIComponent(row.id)}/disable`,
                "POST",
              ),
            )
          }
          onSuccess={(failed) => {
            setSelected((current) =>
              current.filter((id) => !batch.some((row) => row.id === id) || failed.includes(id)),
            );
            if (failed.length)
              Alert.alert(
                t("failed"),
                batch
                  .filter((row) => failed.includes(row.id))
                  .map((row) => row.issue_identifier)
                  .join(", "),
              );
          }}
        />
      )}
      <QueryState query={chats} />
      <QueryState query={issues} />
      {issues.isSuccess && chats.isSuccess && !issues.data.total && !rows.length && <Text>{t("empty")}</Text>}
      {chats.isSuccess &&
        !page &&
        rows.map((row) => {
          const path = `/api/chat/sessions/${encodeURIComponent(row.chat_session_id)}/wakeups/${encodeURIComponent(row.id)}`;
          const project = chatProjectSchema.safeParse(row).data;
          const failed =
            row.last_task_id &&
            ["expired", "fired"].includes(row.status) &&
            ["failed", "cancelled"].includes(row.last_task_status ?? "");
          return (
            <Card key={row.id}>
              <Pressable
                onPress={() => {
                  if (project?.is_project_main && project.project_id)
                    router.push(`/${workspace}/project/${project.project_id}?tab=chat`);
                  else {
                    useChatSessionPickerStore.getState().requestSelect(row.chat_session_id);
                    router.push(`/${workspace}/chat`);
                  }
                }}
              >
                <Text className="font-semibold">{row.title || row.chat_session_title}</Text>
                <Text>
                  {t("chat")} · {t(row.status)} · {localTime(row.ended_at || row.fire_at || row.next_eval_at)}
                </Text>
              </Pressable>
              <Text selectable>{row.instruction}</Text>
              {!!row.last_error && <Text>{row.last_error}</Text>}
              {row.status === "active" && (
                <Actions>
                  <Action
                    ws={ws}
                    label={t("wake")}
                    action={() => api.automationWrite(ws, `${path}/fire`, "POST")}
                  />
                  <Action
                    ws={ws}
                    label={t("cancelFollowup")}
                    confirm={row.title || t("cancelFollowup")}
                    action={() => api.automationWrite(ws, `${path}/cancel`, "POST")}
                    onSuccess={() =>
                      setUndo({
                        title: row.title,
                        restore: () => api.automationWrite(ws, `${path}/restore`, "POST"),
                      })
                    }
                  />
                </Actions>
              )}
              {failed && (
                <Action
                  ws={ws}
                  label={t("retry")}
                  action={() => api.automationWrite(ws, `${path}/retry`, "POST")}
                />
              )}
            </Card>
          );
        })}
      {feed?.items.map((row) => (
        <IssueFollowup
          key={`${row.issue_id}:${row.id}:${row.can_manage}:${row.source}`}
          ws={ws}
          row={row}
          now={issues.dataUpdatedAt}
          setUndo={setUndo}
          selected={selected.includes(row.id)}
          toggle={() =>
            setSelected(
              selected.includes(row.id) ? selected.filter((id) => id !== row.id) : [...selected, row.id],
            )
          }
        />
      ))}
      <Pager
        page={page}
        setPage={(value) => {
          setSelected([]);
          setPage(value);
        }}
        total={feed?.total ?? 0}
      />
    </>
  );
}

function IssueFollowup({
  ws,
  row,
  now,
  setUndo,
  selected,
  toggle,
}: {
  ws: string;
  row: Wakeup;
  now: number;
  setUndo: (undo: Undo) => void;
  selected: boolean;
  toggle: () => void;
}) {
  const { t } = useT("automation");
  const { workspace } = useLocalSearchParams<{ workspace: string }>();
  const [editing, setEditing] = useState(false);
  const [at, setAt] = useState("");
  const path = `/api/issues/${encodeURIComponent(row.issue_id)}`;
  const rule = `${path}/wakeups/${encodeURIComponent(row.id)}`;
  const system = row.source === "system";
  const { status, active: running, withdraw } = followupRun(row);
  const taskId = row.task?.id || row.last_task_id;
  const rearm =
    !row.enabled &&
    ((row.mode === "once" && (!row.disabled_at || !!row.last_task_id)) ||
      (row.kind === "at" && (!row.next_fire_at || Date.parse(row.next_fire_at) <= now)));
  const needsDate = rearm && row.kind === "at";
  return (
    <Card>
      <Pressable onPress={() => router.push(`/${workspace}/issue/${row.issue_id}`)}>
        <Text className="font-semibold">
          {row.issue_identifier} · {row.issue_title}
        </Text>
        <Text>
          {system ? t("child_done") : row.agent_name} ·{" "}
          {t(running ? status : row.enabled ? "active" : "disabled")}
        </Text>
        <Text>
          {row.cron_expression ||
            row.event_types?.join(", ") ||
            (row.condition ? JSON.stringify(row.condition) : t(row.kind))}{" "}
          {localTime(row.next_fire_at)}
        </Text>
      </Pressable>
      <Actions>
        <Text>
          {t("runs7d")} · {row.runs_7d}
        </Text>
        {!!taskId && (
          <Button
            size="sm"
            variant="outline"
            onPress={() => router.push(runTranscriptRoute(workspace, row.issue_id, taskId))}
          >
            <Text>{t("last")}</Text>
          </Button>
        )}
      </Actions>
      {!!row.last_error && <Text className="text-destructive">{row.last_error}</Text>}
      {row.can_manage &&
        !system &&
        (editing ? (
          <EditInstruction ws={ws} path={path} id={row.id} close={() => setEditing(false)} />
        ) : (
          <Actions>
            <Button size="sm" variant="outline" onPress={() => setEditing(true)}>
              <Text>{t("edit")}</Text>
            </Button>
            {row.enabled && (
              <Choices
                options={[[row.id, t("select")]]}
                selected={selected ? row.id : ""}
                onSelect={toggle}
              />
            )}
          </Actions>
        ))}
      {withdraw && (
        <Action
          ws={ws}
          related="issues"
          label={t("withdraw")}
          confirm={row.issue_identifier}
          action={() => api.automationWrite(ws, `${rule}/disable`, "POST")}
        />
      )}
      {row.can_manage &&
        !withdraw &&
        !row.issue_closed &&
        (system ? (
          <Action
            ws={ws}
            label={t(row.enabled ? "disable" : "enable")}
            action={() =>
              api.automationWrite(ws, `${path}/system-wakeups/child_done`, "PUT", { enabled: !row.enabled })
            }
          />
        ) : (
          <>
            {needsDate && !running && (
              <Field label={t("at")} placeholder={t("dateExample")} value={at} onChange={setAt} />
            )}
            <Actions>
              {row.enabled && !running && (
                <Action
                  ws={ws}
                  label={t("wake")}
                  action={() => api.automationWrite(ws, `${rule}/trigger`, "POST")}
                />
              )}
              {row.enabled ? (
                <Action
                  ws={ws}
                  label={t("cancelFollowup")}
                  confirm={row.issue_title}
                  action={() => api.automationWrite(ws, `${rule}/disable`, "POST")}
                  onSuccess={() =>
                    setUndo({
                      title: row.issue_identifier,
                      restore: () =>
                        api.automationWrite(ws, `${rule}/restore`, "POST", { revision: row.revision ?? 0 }),
                    })
                  }
                />
              ) : (
                <Action
                  ws={ws}
                  label={t("enable")}
                  disabled={(running && row.mode !== "continuous") || (needsDate && !(Date.parse(at) > now))}
                  action={() =>
                    api.automationWrite(ws, `${rule}/enable`, "POST", {
                      revision: row.revision ?? 0,
                      rearm,
                      at: needsDate ? new Date(at).toISOString() : undefined,
                    })
                  }
                />
              )}
            </Actions>
          </>
        ))}
    </Card>
  );
}
