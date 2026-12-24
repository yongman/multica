import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  IssueWakeupSchema,
  SearchIssuesResponseSchema,
  WakeupConditionSchema,
} from "@multica/core/api/schemas";
import type { IssueWakeupInput } from "@multica/core/types";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { api } from "@/data/api";
import { followupEvent, type FollowupActor } from "@/data/automation";
import { agentListOptions } from "@/data/queries/agents";
import { memberListOptions } from "@/data/queries/members";
import { automationOptions } from "@/data/queries/automation";
import { useT } from "@/lib/i18n";
import {
  canShowAutomationData,
  SaveForm,
  Choices,
  Field,
  FormButton,
  Options,
  QueryState,
  timezone,
  useAutomationAgents,
} from "./controls";

const wakeups = IssueWakeupSchema.array();

export function EditInstruction({
  ws,
  path,
  id,
  close,
}: {
  ws: string;
  path: string;
  id: string;
  close: () => void;
}) {
  const { t } = useT("automation");
  // The workspace feed omits instructions. Capture the revision together with
  // the original text so a concurrent edit is rejected by the server.
  const rules = useQuery({ ...automationOptions(ws, `${path}/wakeups`, wakeups), refetchInterval: false });
  const current = canShowAutomationData(rules.error) && rules.data?.find((rule) => rule.id === id);
  return (
    <>
      <QueryState query={rules} />
      {rules.isSuccess && !current && <Text>{t("empty")}</Text>}
      {current ? (
        <InstructionForm
          ws={ws}
          path={`${path}/wakeups/${encodeURIComponent(id)}/instruction`}
          instruction={current.instruction}
          revision={current.revision ?? 0}
          close={close}
        />
      ) : (
        <Button size="sm" variant="outline" onPress={close}>
          <Text>{t("cancel")}</Text>
        </Button>
      )}
    </>
  );
}

function InstructionForm({
  ws,
  path,
  instruction,
  revision,
  close,
}: {
  ws: string;
  path: string;
  instruction: string;
  revision: number;
  close: () => void;
}) {
  const { t } = useT("automation");
  const [draft, setDraft] = useState<{
    instruction: string;
    expected_instruction: string;
    revision: number;
  }>();
  return (
    <SaveForm
      ws={ws}
      close={close}
      disabled={!draft?.instruction.trim() || draft.instruction === draft.expected_instruction}
      action={() => api.automationWrite(ws, path, "PATCH", draft)}
      onSuccess={close}
    >
      <Field
        multiline
        label={t("instruction")}
        value={draft?.instruction ?? instruction}
        onChange={(value) =>
          setDraft({ expected_instruction: instruction, revision, ...draft, instruction: value })
        }
      />
    </SaveForm>
  );
}

const events = [
  "comment.created",
  "task.completed",
  "task.failed",
  "task.cancelled",
  "task.queued",
  "task.dispatched",
  "task.started",
  "task.deferred",
  "task.waiting_local_directory",
  "issue.updated",
  "issue.status_changed",
  "issue.assignee_changed",
  "issue.parent_changed",
  "issue.project_changed",
  "issue.labels_changed",
  "issue.properties_changed",
  "issue.metadata_changed",
  "comment.updated",
  "comment.deleted",
  "comment.resolved",
  "comment.unresolved",
  "reaction.added",
  "reaction.removed",
  "attachment.attached",
  "attachment.detached",
];

export function CreateFollowup({
  ws,
  onCancel,
  onCreated,
}: {
  ws: string;
  onCancel: () => void;
  onCreated: () => void;
}) {
  const { t } = useT("automation");
  const [input, setInput] = useState("");
  const [search, setSearch] = useState("");
  const [issue, setIssue] = useState("");
  const [agent, setAgent] = useState("");
  const [instruction, setInstruction] = useState("");
  const [kind, setKind] = useState("at");
  const [at, setAt] = useState("");
  const [cadence, setCadence] = useState("daily");
  const [replyActor, setReplyActor] = useState<FollowupActor | null>(null);
  const [runAgent, setRunAgent] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [condition, setCondition] = useState('{"type":"children_done"}');
  const [mode, setMode] = useState("once");
  const [days, setDays] = useState("7");
  const [maxFires, setMaxFires] = useState("5");
  const [timeout, setTimeoutAction] = useState("end");
  const agents = useAutomationAgents(ws);
  // Event sources may include agents the current member cannot invoke.
  const sources = useQuery(agentListOptions(ws));
  const members = useQuery(memberListOptions(ws));
  const sourceAgents = (sources.data ?? []).filter((row) => !row.archived_at);
  const agentOptions = sourceAgents.map((row): [string, string] => [row.id, row.name]);
  const params = new URLSearchParams({ q: search, include_closed: "false", limit: "20" });
  const results = useQuery({
    ...automationOptions(ws, `/api/issues/search?${params}`, SearchIssuesResponseSchema),
    enabled: !!search,
    refetchInterval: false,
  });
  const issues =
    results.data?.issues.filter(
      (row) => row.workspace_id === ws && !["done", "cancelled"].includes(row.status),
    ) ?? [];
  const target = issues.find((row) => row.id === issue);
  const allowed = agents.data?.some((row) => row.id === agent);
  async function save() {
    if (!target || !allowed) throw new Error(t("denied"));
    const body: IssueWakeupInput = { agent_id: agent, instruction: instruction.trim(), kind: "event" };
    if (kind === "at" || kind === "recurring") {
      if (!(Date.parse(at) > Date.now())) throw new Error(t("future"));
      const timestamp = new Date(at).toISOString();
      if (kind === "at") {
        body.kind = "at";
        body.mode = "once";
        body.at = timestamp;
      } else {
        body.mode = "continuous";
        body.expires_at = timestamp;
        if (cadence === "hourly") {
          body.kind = "every";
          body.interval_seconds = 3600;
        } else {
          body.kind = "cron";
          body.cron_expression = cadence === "daily" ? "0 9 * * *" : "0 9 * * 1-5";
          body.timezone = timezone();
        }
      }
    } else {
      body.mode = mode === "once" ? "once" : "continuous";
      if (body.mode === "continuous") body.max_fires = Number(maxFires);
      body.expires_in_seconds = Number(days) * 86400;
      body.on_timeout = timeout === "wake" ? "wake" : "end";
      if (kind === "condition") {
        const parsed = WakeupConditionSchema.safeParse(JSON.parse(condition));
        if (!parsed.success) throw new Error(t("invalidFilter"));
        body.condition = parsed.data;
      } else {
        Object.assign(body, followupEvent(kind, selected, replyActor, runAgent));
      }
    }
    await api.automationWrite(ws, `/api/issues/${encodeURIComponent(target.id)}/wakeups`, "POST", body);
  }
  return (
    <SaveForm
      ws={ws}
      close={onCancel}
      disabled={!target || !allowed || !instruction.trim() || (kind === "event" && !selected.length)}
      action={save}
      onSuccess={onCreated}
    >
      <Field label={t("searchIssue")} value={input} onChange={setInput} />
      <FormButton
        size="sm"
        variant="outline"
        disabled={!input.trim()}
        onPress={() => {
          setIssue("");
          setSearch(input.trim());
        }}
      >
        <Text>{t("search")}</Text>
      </FormButton>
      {!!search && <QueryState query={results} />}
      {results.isSuccess && !issues.length && <Text>{t("empty")}</Text>}
      <Choices
        selected={issue}
        options={issues.map((row) => [row.id, `${row.identifier} · ${row.title}`])}
        onSelect={(id) => {
          setIssue(id);
          const row = issues.find((record) => record.id === id);
          setAgent(row?.assignee_type === "agent" ? (row.assignee_id ?? "") : "");
        }}
      />
      {target && (
        <>
          <Text>{t("agent")}</Text>
          <QueryState query={agents} />
          {agents.isSuccess && !agents.data.length && <Text>{t("noRuntime")}</Text>}
          <Choices
            selected={agent}
            options={(agents.data ?? []).map((row) => [row.id, row.name])}
            onSelect={setAgent}
          />
          <Field multiline label={t("instruction")} value={instruction} onChange={setInstruction} />
          <Options
            values={["at", "recurring", "reply", "runEnd", "event", "condition"]}
            selected={kind}
            onSelect={setKind}
          />
          {kind === "recurring" && (
            <Options values={["hourly", "daily", "weekdays"]} selected={cadence} onSelect={setCadence} />
          )}
          {kind === "at" || kind === "recurring" ? (
            <Field
              label={t(kind === "at" ? "at" : "expires")}
              value={at}
              onChange={setAt}
              placeholder={t("dateExample")}
            />
          ) : (
            <>
              {kind === "condition" && (
                <Field multiline label={t("condition")} value={condition} onChange={setCondition} />
              )}
              {kind === "reply" && (
                <>
                  <Text>{t("replyBy")}</Text>
                  <Choices
                    options={[["", t("anyone")]]}
                    selected={replyActor?.id ?? ""}
                    onSelect={() => setReplyActor(null)}
                  />
                  <Text>{t("member")}</Text>
                  <QueryState query={members} />
                  <Choices
                    options={(members.data ?? []).map((row) => [row.user_id, row.name || row.email])}
                    selected={replyActor?.type === "member" ? replyActor.id : ""}
                    onSelect={(id) => setReplyActor({ type: "member", id })}
                  />
                  <Text>{t("agent")}</Text>
                  <QueryState query={sources} />
                  <Choices
                    options={agentOptions}
                    selected={replyActor?.type === "agent" ? replyActor.id : ""}
                    onSelect={(id) => setReplyActor({ type: "agent", id })}
                  />
                </>
              )}
              {kind === "runEnd" && (
                <>
                  <Text>{t("runBy")}</Text>
                  <QueryState query={sources} />
                  <Choices
                    options={[["", t("allAgents")], ...agentOptions]}
                    selected={runAgent}
                    onSelect={setRunAgent}
                  />
                </>
              )}
              {kind === "event" && (
                <Choices
                  options={events.map((event) => [event, event])}
                  selected={selected}
                  onSelect={(event) =>
                    setSelected(
                      selected.includes(event)
                        ? selected.filter((key) => key !== event)
                        : [...selected, event],
                    )
                  }
                />
              )}
              <Options values={["once", "continuous"]} selected={mode} onSelect={setMode} />
              {mode === "continuous" && (
                <>
                  <Text>{t("maxFires")}</Text>
                  <Options values={["5", "10", "20", "50"]} selected={maxFires} onSelect={setMaxFires} />
                </>
              )}
              <Text>{t("waitDays")}</Text>
              <Options values={["1", "3", "7", "30"]} selected={days} onSelect={setDays} />
              <Text>{t("timeout")}</Text>
              <Choices
                options={[
                  ["end", t("finish")],
                  ["wake", t("wakeAgent")],
                ]}
                selected={timeout}
                onSelect={setTimeoutAction}
              />
            </>
          )}
        </>
      )}
    </SaveForm>
  );
}
