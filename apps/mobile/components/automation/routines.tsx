import { useRef, useState } from "react";
import { Alert, Pressable, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { AutopilotQuotaUsageSchema, ListAutopilotsResponseSchema } from "@multica/core/api/schemas";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { api, ApiError } from "@/data/api";
import { useAuthStore } from "@/data/auth-store";
import { checkinSchema, routineActions, routinePath } from "@/data/automation";
import { automationOptions, batchRoutines, runRoutine } from "@/data/queries/automation";
import { memberListOptions } from "@/data/queries/members";
import { projectListOptions } from "@/data/queries/projects";
import { agentListOptions } from "@/data/queries/agents";
import { squadListOptions } from "@/data/queries/squads";
import { useT } from "@/lib/i18n";
import { createRequestId } from "@/lib/request-id";
import { Action, Actions, Card, Choices, Field, localTime, Options, QueryState } from "./controls";

export function RunNow({ ws, id }: { ws: string; id: string }) {
  const { t } = useT("automation");
  const key = useRef<string | null>(null);
  return (
    <Action
      ws={ws}
      related="issues"
      primary
      label={t("run")}
      action={() => {
        key.current ??= createRequestId();
        return runRoutine(ws, id, key.current).catch((error) => {
          if (error instanceof ApiError && error.status >= 400 && error.status < 500) key.current = null;
          throw error;
        });
      }}
      onSuccess={(run) => {
        key.current = null;
        Alert.alert(t(run.status, { defaultValue: run.status }), run.failure_reason ?? run.reason_code);
      }}
    />
  );
}

export function Routines({ ws }: { ws: string }) {
  const { t } = useT("automation");
  const { workspace } = useLocalSearchParams<{ workspace: string }>();
  const user = useAuthStore((s) => s.user?.id);
  const list = useQuery(automationOptions(ws, "/api/autopilots", ListAutopilotsResponseSchema));
  const usage = useQuery(automationOptions(ws, "/api/autopilots/usage", AutopilotQuotaUsageSchema));
  const projects = useQuery(projectListOptions(ws));
  const agents = useQuery(agentListOptions(ws));
  const squads = useQuery(squadListOptions(ws));
  const [status, setStatus] = useState("all");
  const members = useQuery(memberListOptions(ws));
  const [kinds, setKinds] = useState<string[]>([]);
  const [modes, setModes] = useState<string[]>([]);
  const [assignees, setAssignees] = useState<string[]>([]);
  const [creators, setCreators] = useState<string[]>([]);
  function toggle(ids: string[], set: (ids: string[]) => void) {
    return (id: string) => set(ids.includes(id) ? ids.filter((value) => value !== id) : [...ids, id]);
  }
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const actors = [...(agents.data ?? []), ...(squads.data ?? [])];
  const matches = (title: string, state: string) =>
    (status === "all" || status === state) && title.toLowerCase().includes(search.trim().toLowerCase());
  const all = (list.data?.autopilots ?? []).filter(
    (row) => row.workspace_id === ws && row.status !== "archived",
  );
  const rows = all.filter(
    (row) =>
      matches(row.title, row.status) &&
      (!kinds.length || row.trigger_kinds?.some((kind) => kinds.includes(kind))) &&
      (!modes.length || modes.includes(row.execution_mode)) &&
      (!assignees.length || assignees.includes(row.assignee_id)) &&
      (!creators.length || creators.includes(row.created_by_id)),
  );
  function actorOption(id: string): [string, string] {
    return [
      id,
      actors.find((a) => a.id === id)?.name ?? members.data?.find((m) => m.user_id === id)?.name ?? id,
    ];
  }
  const checkins = (projects.data ?? []).flatMap((project) => {
    const parsed = checkinSchema.safeParse(project);
    if (
      !parsed.success ||
      project.archived_at ||
      ["completed", "cancelled"].includes(project.status) ||
      (kinds.length && !kinds.includes("schedule")) ||
      modes.length ||
      creators.length ||
      (assignees.length && !assignees.includes(project.lead_agent_id ?? ""))
    )
      return [];
    const info = parsed.data;
    if (!info.checkin_enabled && !info.checkin_paused_reason && !info.checkin_last_checked_at) return [];
    if (!matches(project.title, info.checkin_enabled ? "active" : "paused")) return [];
    return [{ ...project, ...info }];
  });
  const batch = rows.filter((row) => selected.includes(row.id) && row.can_write !== false);
  return (
    <>
      <Actions>
        <Button size="sm" onPress={() => router.push(`/${workspace}/autopilots/new`)}>
          <Text>{t("new")}</Text>
        </Button>
        <Button size="sm" variant="outline" onPress={() => setFilter(!filter)}>
          <Text>{t("filter")}</Text>
        </Button>
        <Button
          size="sm"
          variant="outline"
          onPress={() => {
            setSelecting(!selecting);
            setSelected([]);
          }}
        >
          <Text>{t(selecting ? "cancel" : "select")}</Text>
        </Button>
      </Actions>
      {usage.data?.action === "enforce" && usage.data.reached && (
        <Text className="text-destructive">
          {t("limit")} {localTime(usage.data.reset_at)}
        </Text>
      )}
      {filter && (
        <Card>
          <Field label={t("name")} value={search} onChange={setSearch} />
          <Options values={["all", "active", "paused"]} selected={status} onSelect={setStatus} />
          <Choices
            options={["schedule", "webhook", "api"].map((k) => [k, t(k)])}
            selected={kinds}
            onSelect={toggle(kinds, setKinds)}
          />
          <Choices
            options={["create_issue", "run_only"].map((k) => [k, t(k)])}
            selected={modes}
            onSelect={toggle(modes, setModes)}
          />
          <Text>{t("assignee")}</Text>
          <Choices
            options={[...new Set(all.map((row) => row.assignee_id))].map(actorOption)}
            selected={assignees}
            onSelect={toggle(assignees, setAssignees)}
          />
          <Text>{t("creator")}</Text>
          <Choices
            options={[...new Set(all.map((row) => row.created_by_id))].map(actorOption)}
            selected={creators}
            onSelect={toggle(creators, setCreators)}
          />
          <Button
            size="sm"
            variant="outline"
            onPress={() => {
              setKinds([]);
              setModes([]);
              setAssignees([]);
              setCreators([]);
              setSearch("");
              setStatus("all");
            }}
          >
            <Text>{t("reset")}</Text>
          </Button>
        </Card>
      )}
      {!!batch.length && (
        <Actions>
          {(["active", "paused", "delete"] as const).map((action) => (
            <Action
              key={action}
              ws={ws}
              label={`${t(action === "active" ? "resume" : action === "paused" ? "pause" : "delete")} (${batch.length})`}
              confirm={action === "delete" ? batch.map((row) => row.title).join("\n") : undefined}
              action={() => batchRoutines(ws, batch, action)}
              onSuccess={(failed) => {
                setSelected((current) =>
                  current.filter((id) => !batch.some((row) => row.id === id) || failed.includes(id)),
                );
                if (failed.length)
                  Alert.alert(
                    t("failed"),
                    batch
                      .filter((row) => failed.includes(row.id))
                      .map((row) => row.title)
                      .join("\n"),
                  );
              }}
            />
          ))}
        </Actions>
      )}
      <QueryState query={list} />
      <QueryState query={projects} />
      {list.isSuccess && projects.isSuccess && !rows.length && !checkins.length && <Text>{t("empty")}</Text>}
      {list.isSuccess &&
        rows.map((row) => {
          const { write, run } = routineActions(row);
          const path = routinePath(row.id);
          const active = row.status === "active";
          const actor = actors.find((a) => a.id === row.assignee_id);
          return (
            <Card key={row.id}>
              <Pressable
                accessibilityRole="button"
                className="gap-1"
                onPress={() => router.push(`/${workspace}/autopilots/${row.id}`)}
              >
                <Text className="font-semibold">{row.title}</Text>
                <Text className="text-sm text-muted-foreground">
                  {[actor?.name, t(row.execution_mode), t(row.status), !write && t("readonly")]
                    .filter(Boolean)
                    .join(" · ")}
                </Text>
                <Text className="text-sm">
                  {row.trigger_kinds?.map((k) => t(k)).join(" · ") || t("manual")}{" "}
                  {active && row.next_run_at && localTime(row.next_run_at)}
                </Text>
                {row.last_run_at && (
                  <Text className="text-sm text-muted-foreground">
                    {t("last")} {localTime(row.last_run_at)} {row.last_run_status && t(row.last_run_status)}
                  </Text>
                )}
              </Pressable>
              {write &&
                (selecting ? (
                  <Choices
                    options={[[row.id, t("select")]]}
                    selected={selected}
                    onSelect={(id) =>
                      setSelected(
                        selected.includes(id) ? selected.filter((value) => value !== id) : [...selected, id],
                      )
                    }
                  />
                ) : (
                  <Actions>
                    {run && <RunNow ws={ws} id={row.id} />}
                    <Action
                      ws={ws}
                      label={t(active ? "pause" : "resume")}
                      action={() =>
                        api.automationWrite(ws, path, "PATCH", { status: active ? "paused" : "active" })
                      }
                    />
                  </Actions>
                ))}
            </Card>
          );
        })}
      {checkins.map((project) => {
        const allowed =
          !!project.lead_agent_id &&
          (!project.chat_session_owner_id || project.chat_session_owner_id === user);
        const path = `/api/projects/${project.id}`;
        return (
          <Card key={project.id}>
            <Pressable onPress={() => router.push(`/${workspace}/project/${project.id}`)}>
              <Text className="font-semibold">
                {project.title} · {t("checkin")}
              </Text>
              <Text>{project.checkin_enabled ? localTime(project.checkin_next_at) : t("paused")}</Text>
            </Pressable>
            {allowed ? (
              <Actions>
                <Action
                  ws={ws}
                  related="projects"
                  label={t("run")}
                  action={() => api.automationWrite(ws, `${path}/checkin/run`, "POST")}
                  onSuccess={() => Alert.alert(t("started"))}
                />
                <Action
                  ws={ws}
                  related="projects"
                  label={t(project.checkin_enabled ? "pause" : "resume")}
                  action={() =>
                    api.automationWrite(ws, path, "PUT", {
                      checkin_enabled: !project.checkin_enabled,
                      checkin_interval_seconds: project.checkin_interval_seconds || 14400,
                    })
                  }
                />
              </Actions>
            ) : (
              <View>
                <Text>{t("readonly")}</Text>
              </View>
            )}
          </Card>
        );
      })}
    </>
  );
}
