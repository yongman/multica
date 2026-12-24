import { assertAutomationContext } from "@/data/queries/automation";
import { currentSessionEpoch } from "@/data/session-epoch";
import { useState } from "react";
import { Alert } from "react-native";
import * as Clipboard from "expo-clipboard";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { api } from "@/data/api";
import { filtersSchema, type Trigger } from "@/data/automation";
import { getServerConfig } from "@/data/server-config-store";
import { joinServerPath } from "@/lib/server-url";
import { useT } from "@/lib/i18n";
import { Action, Actions, Card, Field, localTime, Options, timezone } from "./controls";
import { previewCron, Schedule } from "./editor";

function TriggerEditor({
  ws,
  path,
  trigger: current,
  close,
}: {
  ws: string;
  path: string;
  trigger?: Trigger;
  close: () => void;
}) {
  const { t } = useT("automation");
  const [trigger] = useState(current);
  const [kind, setKind] = useState(trigger?.kind ?? "schedule");
  const [label, setLabel] = useState(trigger?.label ?? "");
  const [cron, setCron] = useState(trigger?.cron_expression ?? "0 9 * * 1-5");
  const [zone, setZone] = useState(trigger?.timezone ?? timezone());
  const original = JSON.stringify(trigger?.event_filters ?? [], null, 2);
  const [filters, setFilters] = useState(original);
  async function save() {
    const epoch = currentSessionEpoch();
    const body: Record<string, unknown> = trigger ? {} : { kind };
    if (label.trim() !== (trigger?.label ?? "")) body.label = label.trim();
    if (kind === "schedule" && (cron !== trigger?.cron_expression || zone !== trigger.timezone)) {
      if (!(await previewCron(ws, cron, zone))?.length) throw new Error(t("invalidSchedule"));
      body.cron_expression = cron;
      body.timezone = zone;
    }
    if (kind === "webhook" && filters !== original) {
      const result = filtersSchema.safeParse(JSON.parse(filters));
      if (!result.success) throw new Error(t("invalidFilter"));
      if (
        result.data.some((item) => item.conditions?.length) &&
        !(await api.getConfig()).webhook_payload_conditions_supported
      ) {
        throw new Error(t("unsupported"));
      }
      body.event_filters = result.data;
    }
    assertAutomationContext(ws, epoch);
    if (Object.keys(body).length) await api.automationWrite(ws, path, trigger ? "PATCH" : "POST", body);
  }
  return (
    <>
      {!trigger && <Options values={["schedule", "webhook"]} selected={kind} onSelect={setKind} />}
      <Field label={t("label")} value={label} onChange={setLabel} />
      {kind === "schedule" && (
        <Schedule ws={ws} cron={cron} zone={zone} setCron={setCron} setZone={setZone} />
      )}
      {kind === "webhook" && (
        <>
          <Field label={t("filters")} multiline value={filters} onChange={setFilters} />
          <Text selectable className="text-xs text-muted-foreground">
            {'[{"event":"issues","actions":["opened"]}]'}
          </Text>
        </>
      )}
      <Actions>
        <Action ws={ws} label={t("save")} action={save} onSuccess={close} primary />
        <Button size="sm" variant="outline" onPress={close}>
          <Text>{t("cancel")}</Text>
        </Button>
      </Actions>
    </>
  );
}

export function Triggers({
  ws,
  path,
  items,
  write,
  active,
}: {
  active: boolean;
  ws: string;
  path: string;
  items: Trigger[];
  write: boolean;
}) {
  const { t } = useT("automation");
  const [revealed, setRevealed] = useState("");
  const [editing, setEditing] = useState("");
  const close = () => setEditing("");
  return (
    <>
      {!items.length && <Text>{t("manual")}</Text>}
      {items.map((item) => {
        const endpoint = `${path}/triggers/${encodeURIComponent(item.id)}`;
        const urlPath =
          item.webhook_path || (item.webhook_token && `/api/webhooks/autopilots/${item.webhook_token}`);
        const url = item.webhook_url || (urlPath && joinServerPath(getServerConfig().apiUrl, urlPath));
        return (
          <Card key={item.id}>
            <Text className="font-semibold">
              {item.label || t(item.kind)} · {t(item.enabled ? "active" : "disabled")}
            </Text>
            {item.kind === "schedule" && (
              <Text selectable>
                {item.cron_expression} · {item.timezone}
              </Text>
            )}
            {active && item.enabled && !!item.next_run_at && (
              <Text>
                {t("nextRun")} {localTime(item.next_run_at)}
              </Text>
            )}
            {!!item.last_fired_at && (
              <Text>
                {t("last")} {localTime(item.last_fired_at)}
              </Text>
            )}
            {!!item.event_filters?.length && (
              <Text selectable>{JSON.stringify(item.event_filters, null, 2)}</Text>
            )}
            {write && item.kind === "webhook" && revealed === item.id && !!url && (
              <Text selectable>{url}</Text>
            )}
            {write && item.kind === "webhook" && (
              <Actions>
                {!!url && (
                  <Button
                    size="sm"
                    variant="outline"
                    onPress={() => setRevealed(revealed === item.id ? "" : item.id)}
                  >
                    <Text>{t(revealed === item.id ? "hideUrl" : "showUrl")}</Text>
                  </Button>
                )}
                {!!url && (
                  <Button
                    size="sm"
                    variant="outline"
                    onPress={async () => {
                      const copied = await Clipboard.setStringAsync(url).catch(() => false);
                      Alert.alert(t(copied ? "copied" : "failed"));
                    }}
                  >
                    <Text>{t("copyUrl")}</Text>
                  </Button>
                )}
                <Action
                  ws={ws}
                  label={t("rotate")}
                  confirm={t("rotateHint")}
                  onSuccess={() => setRevealed("")}
                  action={() => api.automationWrite(ws, `${endpoint}/rotate-webhook-token`, "POST")}
                />
              </Actions>
            )}
            {write &&
              (editing === item.id ? (
                <TriggerEditor ws={ws} path={endpoint} trigger={item} close={close} />
              ) : (
                <Actions>
                  {["webhook", "schedule"].includes(item.kind) && (
                    <Button size="sm" variant="outline" onPress={() => setEditing(item.id)}>
                      <Text>{t("edit")}</Text>
                    </Button>
                  )}
                  <Action
                    ws={ws}
                    label={t(item.enabled ? "disable" : "enable")}
                    action={() => api.automationWrite(ws, endpoint, "PATCH", { enabled: !item.enabled })}
                  />
                  <Action
                    ws={ws}
                    label={t("delete")}
                    confirm={item.label || t(item.kind)}
                    action={() => api.automationWrite(ws, endpoint, "DELETE")}
                  />
                </Actions>
              ))}
          </Card>
        );
      })}
      {write &&
        (editing === "new" ? (
          <Card>
            <TriggerEditor ws={ws} path={`${path}/triggers`} close={close} />
          </Card>
        ) : (
          <Button onPress={() => setEditing("new")}>
            <Text>{t("addTrigger")}</Text>
          </Button>
        ))}
    </>
  );
}
