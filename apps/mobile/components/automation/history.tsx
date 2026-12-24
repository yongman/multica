import { useState } from "react";
import { Alert } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import {
  AutopilotRunSchema,
  ListWebhookDeliveriesResponseSchema,
  WebhookDeliveryResponseSchema,
} from "@multica/core/api/schemas";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { TranscriptEntry } from "@/components/issue/run-transcript";
import { runTranscriptMessagesOptions } from "@/data/queries/chat";
import { buildRunTranscriptEntries } from "@/lib/run-transcript";
import { redactSecrets } from "@multica/core/security/redact-secrets";
import { Markdown } from "@/lib/markdown";
import { api } from "@/data/api";
import { canReplay, pageParams, runsSchema } from "@/data/automation";
import { automationOptions, replayDelivery } from "@/data/queries/automation";
import { useT } from "@/lib/i18n";
import { Action, Card, QueryState, Pager, localTime } from "./controls";

type Props = { ws: string; path: string; write: boolean };
export function History({ ws, path, write }: Props) {
  const { t } = useT("automation");
  const { workspace } = useLocalSearchParams<{ workspace: string }>();
  const [page, setPage] = useState(0);
  const [open, setOpen] = useState("");
  const runs = useQuery(automationOptions(ws, `${path}/runs?${pageParams(page)}`, runsSchema));
  return (
    <>
      <QueryState query={runs} />
      {runs.data?.total === 0 && <Text>{t("empty")}</Text>}
      {runs.data?.runs.map((run) => (
        <Card key={run.id}>
          <Text className="font-semibold">
            {t(run.status)} · {t(run.source)}
          </Text>
          <Text>{localTime(run.triggered_at)}</Text>
          {!!run.failure_reason && <Text selectable>{run.failure_reason}</Text>}
          {run.issue_id && (
            <Button variant="outline" onPress={() => router.push(`/${workspace}/issue/${run.issue_id}`)}>
              <Text>{t("issue")}</Text>
            </Button>
          )}
          {write && run.task_id && !run.issue_id && run.status === "running" && (
            <Action
              ws={ws}
              label={t("stop")}
              confirm={t("stop")}
              action={() => api.cancelTaskById(run.task_id!)}
            />
          )}
          <Button variant="outline" onPress={() => setOpen(open === run.id ? "" : run.id)}>
            <Text>{t("result")}</Text>
          </Button>
          {open === run.id && <RunResult ws={ws} path={`${path}/runs/${encodeURIComponent(run.id)}`} />}
        </Card>
      ))}
      <Pager page={page} setPage={setPage} total={runs.data?.total ?? 0} />
    </>
  );
}

function RunResult({ ws, path }: { ws: string; path: string }) {
  const run = useQuery(automationOptions(ws, path, AutopilotRunSchema));
  const result = run.data?.result;
  const taskId = run.data?.issue_id ? null : run.data?.task_id;
  const transcript = useQuery({
    ...runTranscriptMessagesOptions(taskId),
    refetchInterval: run.data?.status === "running" ? 5000 : false,
  });
  const status =
    run.data?.status === "running" ? "running" : run.data?.status === "failed" ? "failed" : "completed";
  return (
    <>
      <QueryState query={run} />
      {run.data && (
        <>
          {taskId && <QueryState query={transcript} />}
          {buildRunTranscriptEntries(transcript.data ?? []).map((item) => (
            <TranscriptEntry key={`${item.task_id}-${item.seq}`} item={item} status={status} />
          ))}
          {typeof result === "string" ? (
            <Markdown content={redactSecrets(result)} />
          ) : (
            result != null && <Text selectable>{redactSecrets(JSON.stringify(result, null, 2))}</Text>
          )}
          {run.data.trigger_payload != null && (
            <Text selectable>{redactSecrets(JSON.stringify(run.data.trigger_payload, null, 2))}</Text>
          )}
        </>
      )}
    </>
  );
}

export function Deliveries({ ws, path, write }: Props) {
  const { t } = useT("automation");
  const [page, setPage] = useState(0);
  const [open, setOpen] = useState("");
  const deliveries = useQuery(
    automationOptions(ws, `${path}/deliveries?${pageParams(page)}`, ListWebhookDeliveriesResponseSchema),
  );
  return (
    <>
      <QueryState query={deliveries} />
      {deliveries.data?.total === 0 && <Text>{t("empty")}</Text>}
      {deliveries.data?.deliveries.map((row) => {
        const endpoint = `${path}/deliveries/${encodeURIComponent(row.id)}`;
        return (
          <Card key={row.id}>
            <Text>
              {row.event} · {t(row.status)} · {localTime(row.received_at)}
            </Text>
            <Button variant="outline" onPress={() => setOpen(open === row.id ? "" : row.id)}>
              <Text>{t("details")}</Text>
            </Button>
            {open === row.id && <Delivery ws={ws} path={endpoint} />}
            {write && canReplay(row) && (
              <Action
                ws={ws}
                label={t("replay")}
                confirm={row.event}
                action={() => replayDelivery(ws, endpoint)}
                onSuccess={(delivery) => Alert.alert(t(delivery.status))}
              />
            )}
          </Card>
        );
      })}
      <Pager page={page} setPage={setPage} total={deliveries.data?.total ?? 0} />
    </>
  );
}
function Delivery({ ws, path }: { ws: string; path: string }) {
  const detail = useQuery(automationOptions(ws, path, WebhookDeliveryResponseSchema));
  return (
    <>
      <QueryState query={detail} />
      {detail.data && <Text selectable>{redactSecrets(JSON.stringify(detail.data, null, 2))}</Text>}
    </>
  );
}
