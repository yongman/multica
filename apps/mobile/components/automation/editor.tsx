import { currentSessionEpoch } from "@/data/session-epoch";
import { useState } from "react";
import { Alert } from "react-native";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { CronPreviewResponseSchema } from "@multica/core/api/schemas";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { api } from "@/data/api";
import { routinePath, validQuietHours, type Routine, type QuietHours } from "@/data/automation";
import { assertAutomationContext, createRoutine } from "@/data/queries/automation";
import { projectListOptions } from "@/data/queries/projects";
import { squadListOptions } from "@/data/queries/squads";
import { memberListOptions } from "@/data/queries/members";
import { useT } from "@/lib/i18n";
import {
  Action,
  Actions,
  Card,
  Choices,
  Field,
  Options,
  QueryState,
  QuietEditor,
  localTime,
  timezone,
  useAutomationAgents,
} from "./controls";

export async function previewCron(ws: string, expr: string, tz: string) {
  const path = `/api/autopilots/cron-preview?${new URLSearchParams({ expr, tz })}`;
  return (await api.automationData(ws, path, CronPreviewResponseSchema)).next_runs;
}

export function Schedule({
  ws,
  cron,
  zone,
  setCron,
  setZone,
}: {
  ws: string;
  cron: string;
  zone: string;
  setCron: (value: string) => void;
  setZone: (value: string) => void;
}) {
  const { t } = useT("automation");
  return (
    <>
      <Field label={t("cron")} value={cron} onChange={setCron} placeholder="0 9 * * 1-5" />
      <Field label={t("timezone")} value={zone} onChange={setZone} />
      <Action
        ws={ws}
        label={t("preview")}
        action={() => previewCron(ws, cron, zone)}
        onSuccess={(times) =>
          Alert.alert(t("preview"), times?.map(localTime).join("\n") || t("invalidSchedule"))
        }
      />
    </>
  );
}

const templates = [
  ["daily_news", "0 9 * * *"],
  ["pr_review", "0 10 * * 1-5"],
  ["bug_triage", "0 9 * * 1-5"],
  ["weekly_progress", "0 17 * * 1"],
  ["dependency_audit", "0 8 * * 1"],
  ["documentation_check", "0 14 * * 1"],
] as const;

export function Editor({
  ws,
  routine: current,
  close,
}: {
  ws: string;
  routine?: Routine;
  close: () => void;
}) {
  const { t } = useT("automation");
  const { workspace } = useLocalSearchParams<{ workspace: string }>();
  // Diff against the version the user opened, even when a background refetch
  // updates the detail while the form is dirty.
  const [routine] = useState(current);
  const agents = useAutomationAgents(ws);
  const squads = useQuery(squadListOptions(ws));
  const projects = useQuery(projectListOptions(ws));
  const members = useQuery(memberListOptions(ws));
  const [title, setTitle] = useState(routine?.title ?? "");
  const [description, setDescription] = useState(routine?.description ?? "");
  const [assignee, setAssignee] = useState(routine?.assignee_id ?? "");
  const [type, setType] = useState(routine?.assignee_type ?? "agent");
  const [mode, setMode] = useState(routine?.execution_mode ?? "create_issue");
  const [project, setProject] = useState(routine?.project_id ?? "");
  const [subscribers, setSubscribers] = useState(() => routine?.subscribers?.map((row) => row.user_id) ?? []);
  const [kind, setKind] = useState("schedule");
  const [cron, setCron] = useState("0 9 * * 1-5");
  const [zone, setZone] = useState(timezone);
  const [hours, setHours] = useState<QuietHours | null>(routine?.quiet_hours ?? null);
  const available = agents.data ?? [];
  const teams =
    squads.data?.filter((s) => !s.archived_at && available.some((a) => a.id === s.leader_id)) ?? [];
  const candidates = type === "squad" ? teams : available;
  const allowed =
    candidates.some((item) => item.id === assignee) ||
    (routine && routine.assignee_id === assignee && type === routine.assignee_type);

  async function save() {
    const epoch = currentSessionEpoch();
    const body = {
      title: title.trim(),
      description: description.trim() || null,
      execution_mode: mode,
      assignee_type: type,
      assignee_id: assignee,
      project_id: project || null,
      quiet_hours: hours,
      subscribers: subscribers.map((user_id) => ({ user_id, user_type: "member" })),
    };
    if (routine) {
      const changes = Object.fromEntries(
        Object.entries(body).filter(([key, value]) => {
          if (key === "assignee_type" || key === "assignee_id")
            return type !== routine?.assignee_type || assignee !== routine?.assignee_id;
          if (key === "subscribers")
            return subscribers.join() !== (routine?.subscribers ?? []).map((row) => row.user_id).join();
          return value !== (routine?.[key] ?? null);
        }),
      );
      if (Object.keys(changes).length)
        await api.automationWrite(ws, routinePath(routine.id), "PATCH", changes);
      return;
    }
    if (kind === "schedule" && !(await previewCron(ws, cron, zone))?.length)
      throw new Error(t("invalidSchedule"));
    assertAutomationContext(ws, epoch);
    const created = await createRoutine(ws, body);
    // Creating the routine and attaching its first trigger are separate writes.
    // Always open the saved record so retrying a trigger never creates a duplicate.
    try {
      assertAutomationContext(ws, epoch);
      await api.automationWrite(
        ws,
        `${routinePath(created.id)}/triggers`,
        "POST",
        kind === "schedule" ? { kind, cron_expression: cron, timezone: zone } : { kind },
      );
      return { id: created.id, partial: false };
    } catch {
      return { id: created.id, partial: true };
    }
  }

  return (
    <>
      <Stack.Screen options={{ title: t(routine ? "edit" : "new") }} />
      {!routine && !title && !description && (
        <Choices
          selected=""
          options={templates.map(([key]) => [key, t(key)])}
          onSelect={(id) => {
            const template = templates.find(([key]) => key === id);
            if (!template) return;
            setTitle(t(id));
            setDescription(t(`${id}_prompt`));
            setKind("schedule");
            setCron(template[1]);
          }}
        />
      )}
      <Field label={t("name")} value={title} onChange={setTitle} />
      <Field label={t("instruction")} multiline value={description} onChange={setDescription} />
      <Card>
        <Text>{t("assignee")}</Text>
        <Options
          values={["agent", "squad"]}
          selected={type}
          onSelect={(value) => {
            setType(value);
            setAssignee("");
          }}
        />
        <QueryState query={agents} />
        {type === "squad" && <QueryState query={squads} />}
        <Choices options={candidates.map((a) => [a.id, a.name])} selected={assignee} onSelect={setAssignee} />
        {!candidates.length && <Text>{t("noRuntime")}</Text>}
      </Card>
      <Options values={["create_issue", "run_only"]} selected={mode} onSelect={setMode} />
      <Card>
        <Text>{t("project")}</Text>
        <QueryState query={projects} />
        <Choices
          options={[
            ["", t("none")],
            ...(projects.data ?? [])
              .filter((p) => !p.archived_at)
              .map((p): [string, string] => [p.id, p.title]),
          ]}
          selected={project}
          onSelect={setProject}
        />
        {mode === "create_issue" && (
          <>
            <Text>{t("subscribers")}</Text>
            <QueryState query={members} />
            <Choices
              options={(members.data ?? []).map((m) => [m.user_id, m.name || m.email])}
              selected={subscribers}
              onSelect={(id) =>
                setSubscribers(
                  subscribers.includes(id)
                    ? subscribers.filter((value) => value !== id)
                    : [...subscribers, id],
                )
              }
            />
          </>
        )}
      </Card>
      {!routine && (
        <Card>
          <Options values={["schedule", "webhook"]} selected={kind} onSelect={setKind} />
          {kind === "schedule" && (
            <Schedule ws={ws} cron={cron} zone={zone} setCron={setCron} setZone={setZone} />
          )}
        </Card>
      )}
      {(routine || kind === "schedule") && <QuietEditor value={hours} onChange={setHours} />}
      <Actions>
        <Action
          ws={ws}
          primary
          label={t("save")}
          disabled={!title.trim() || !allowed || !validQuietHours(hours)}
          action={save}
          onSuccess={(result) => {
            if (!result) return close();
            router.replace(`/${workspace}/autopilots/${result.id}`);
            if (result.partial) Alert.alert(t("partial"));
          }}
        />
        <Button size="sm" variant="outline" onPress={close}>
          <Text>{t("cancel")}</Text>
        </Button>
      </Actions>
    </>
  );
}
