import { useState } from "react";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import {
  Action,
  Actions,
  AutomationScreen,
  canShowAutomationData,
  Card,
  Options,
  QueryState,
} from "@/components/automation/controls";
import { Editor } from "@/components/automation/editor";
import { History, Deliveries } from "@/components/automation/history";
import { RunNow } from "@/components/automation/routines";
import { Triggers } from "@/components/automation/triggers";
import { api } from "@/data/api";
import { routineActions, routineDetailSchema, routinePath } from "@/data/automation";
import { automationOptions } from "@/data/queries/automation";
import { memberListOptions } from "@/data/queries/members";
import { agentListOptions } from "@/data/queries/agents";
import { squadListOptions } from "@/data/queries/squads";
import { projectListOptions } from "@/data/queries/projects";
import { useT } from "@/lib/i18n";
import { Markdown } from "@/lib/markdown";

export default function RoutineDetail() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <AutomationScreen>{(ws) => <Detail key={id} ws={ws} id={id} />}</AutomationScreen>;
}

function Detail({ ws, id }: { ws: string; id: string }) {
  const { t } = useT("automation");
  const { workspace } = useLocalSearchParams<{ workspace: string }>();
  const [section, setSection] = useState("details");
  const path = routinePath(id);
  const detail = useQuery(automationOptions(ws, path, routineDetailSchema));
  const members = useQuery(memberListOptions(ws));
  const agents = useQuery(agentListOptions(ws));
  const squads = useQuery(squadListOptions(ws));
  const projects = useQuery(projectListOptions(ws));
  if (!detail.data || !canShowAutomationData(detail.error)) return <QueryState query={detail} />;
  const { autopilot: row, triggers, collaborators } = detail.data;
  if (row.workspace_id !== ws || row.id !== id) return <Text>{t("denied")}</Text>;
  const { write, manage, run } = routineActions(row);
  const active = row.status === "active";
  const actor = (row.assignee_type === "squad" ? squads.data : agents.data)?.find(
    (item) => item.id === row.assignee_id,
  );
  const project = projects.data?.find((item) => item.id === row.project_id);
  const sections = ["details", "triggers", "history"];
  if (triggers.some((item) => item.kind === "webhook")) sections.push("deliveries");
  if (manage) sections.push("access");
  if (write && section === "edit")
    return (
      <>
        <QueryState query={detail} />
        <Editor ws={ws} routine={row} close={() => setSection("details")} />
      </>
    );
  const tab = sections.includes(section) ? section : "details";
  return (
    <>
      <Stack.Screen options={{ title: row.title }} />
      <QueryState query={detail} />
      <Options values={sections} selected={tab} onSelect={setSection} />
      {tab === "details" && (
        <>
          <Card>
            <Text className="text-lg font-semibold">{row.title}</Text>
            <Text>
              {t(row.status)} · {t(row.execution_mode)} · {actor?.name ?? row.assignee_id}
            </Text>
            {!!row.pause_reason && <Text>{row.pause_reason}</Text>}
            {!!row.quiet_hours && (
              <Text>
                {t("quiet")} ·{" "}
                {row.quiet_hours.enabled
                  ? `${row.quiet_hours.start} – ${row.quiet_hours.end} ${row.quiet_hours.timezone}`
                  : t("off")}
              </Text>
            )}
            {!!row.description && <Markdown content={row.description} />}
            {project && (
              <Button variant="outline" onPress={() => router.push(`/${workspace}/project/${project.id}`)}>
                <Text numberOfLines={1}>{project.title}</Text>
              </Button>
            )}
            {!!row.subscribers?.length && (
              <Text>
                {t("subscribers")} ·{" "}
                {row.subscribers
                  .map((sub) => members.data?.find((m) => m.user_id === sub.user_id)?.name ?? sub.user_id)
                  .join(", ")}
              </Text>
            )}
          </Card>
          {write ? (
            <Actions>
              {run && <RunNow ws={ws} id={id} />}
              {row.status !== "archived" && (
                <Action
                  ws={ws}
                  label={t(active ? "pause" : "resume")}
                  action={() =>
                    api.automationWrite(ws, path, "PATCH", { status: active ? "paused" : "active" })
                  }
                />
              )}
              <Button size="sm" variant="outline" onPress={() => setSection("edit")}>
                <Text>{t("edit")}</Text>
              </Button>
              <Action
                ws={ws}
                label={t("delete")}
                confirm={row.title}
                action={() => api.automationWrite(ws, path, "DELETE")}
                onSuccess={() => router.dismissTo(`/${workspace}/autopilots`)}
              />
            </Actions>
          ) : (
            <Text>{t("readonly")}</Text>
          )}
        </>
      )}
      {tab === "triggers" && <Triggers active={active} ws={ws} path={path} items={triggers} write={write} />}
      {tab === "history" && <History ws={ws} path={path} write={write} />}
      {tab === "deliveries" && <Deliveries ws={ws} path={path} write={write} />}
      {tab === "access" && manage && (
        <>
          <QueryState query={members} />
          {members.data
            ?.filter((m) => m.role === "member" && m.user_id !== row.created_by_id)
            .map((member) => {
              const granted = collaborators.some((item) => item.user_id === member.user_id);
              return (
                <Card key={member.user_id}>
                  <Text>{member.name || member.email}</Text>
                  <Action
                    ws={ws}
                    label={t(granted ? "revoke" : "grant")}
                    confirm={granted ? member.name : undefined}
                    action={() =>
                      granted
                        ? api.automationWrite(ws, `${path}/collaborators/${member.user_id}`, "DELETE")
                        : api.automationWrite(ws, `${path}/collaborators`, "POST", {
                            user_id: member.user_id,
                          })
                    }
                  />
                </Card>
              );
            })}
        </>
      )}
    </>
  );
}
