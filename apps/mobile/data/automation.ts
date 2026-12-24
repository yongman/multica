import { z } from "zod";
import { AutopilotRunSchema, ListAutopilotsResponseSchema } from "@multica/core/api/schemas";

export const quietHoursSchema = z.object({
  enabled: z.boolean(),
  start: z.string(),
  end: z.string(),
  timezone: z.string(),
});
export type QuietHours = z.infer<typeof quietHoursSchema>;
const recipient = z.object({ user_id: z.string() });
const scalar = z.union([z.string(), z.boolean(), z.number()]);
export const filtersSchema = z.array(
  z
    .object({
      event: z.string().min(1),
      actions: z.array(z.string()).optional(),
      conditions: z
        .array(
          z
            .object({
              path: z.string().min(1),
              op: z.enum(["equals", "not_equals", "contains", "in", "exists"]),
              value: scalar.optional(),
              values: z.array(scalar).optional(),
              ignore_case: z.boolean().optional(),
            })
            .strict(),
        )
        .optional(),
    })
    .strict(),
);
export const triggerSchema = z.object({
  id: z.string().min(1),
  kind: z.string(),
  enabled: z.boolean(),
  label: z.string().nullish(),
  next_run_at: z.string().nullish(),
  last_fired_at: z.string().nullish(),
  cron_expression: z.string().nullish(),
  timezone: z.string().nullish(),
  webhook_url: z.string().nullish(),
  webhook_path: z.string().nullish(),
  webhook_token: z.string().nullish(),
  event_filters: z.array(z.unknown()).nullish(),
});
export type Trigger = z.infer<typeof triggerSchema>;
export const routineSchema = ListAutopilotsResponseSchema.shape.autopilots.removeDefault().element.extend({
  id: z.string().min(1),
  subscribers: recipient.array().nullish(),
  quiet_hours: quietHoursSchema.nullish(),
  pause_reason: z.string().nullish(),
});
export type Routine = z.infer<typeof routineSchema>;
export const routineDetailSchema = z.object({
  autopilot: routineSchema,
  triggers: triggerSchema
    .array()
    .nullish()
    .transform((rows) => rows ?? []),
  collaborators: recipient
    .array()
    .nullish()
    .transform((rows) => rows ?? []),
});
export type RoutineDetail = z.infer<typeof routineDetailSchema>;
export const runsSchema = z.object({ runs: AutopilotRunSchema.array(), total: z.number() });
export const checkinSchema = z.object({
  checkin_enabled: z.boolean().optional(),
  checkin_interval_seconds: z.number().optional(),
  checkin_next_at: z.string().nullish(),
  checkin_last_checked_at: z.string().nullish(),
  checkin_paused_reason: z.string().nullish(),
  checkin_last_outcome: z.string().nullish(),
});
export const chatProjectSchema = z.object({
  is_project_main: z.boolean().optional(),
  project_id: z.string().nullish(),
});

export function automationAccess(role?: string | null) {
  const admin = role === "owner" || role === "admin";
  return { admin, visible: admin || role === "member" };
}

export function routineActions(row: Pick<Routine, "status" | "can_write" | "can_manage_access">) {
  const write = row.can_write !== false;
  return { write, manage: write && (row.can_manage_access ?? true), run: write && row.status === "active" };
}

export function canReplay(delivery: { status: string; signature_status: string }) {
  return delivery.signature_status !== "invalid" && !["queued", "rejected"].includes(delivery.status);
}

export function matchesChat(
  row: { kind: "at" | "condition" | "check"; status: string; agent_id: string },
  filters: { scope: string; kind: string; source: string; agent_id: string },
) {
  const kind = { at: "at", condition: "event", check: "recurring" }[row.kind];
  return (
    (!filters.source || filters.source === "agent") &&
    (!filters.agent_id || filters.agent_id === row.agent_id) &&
    (filters.kind === "all" || filters.kind === kind) &&
    (filters.scope === "all" || filters.scope === (row.status === "active" ? "active" : "ended"))
  );
}

export function validQuietHours(hours: QuietHours | null) {
  if (!hours?.enabled) return true;
  const time = /^([01]\d|2[0-3]):[0-5]\d$/;
  return (
    !!hours.timezone.trim() && time.test(hours.start) && time.test(hours.end) && hours.start !== hours.end
  );
}

export const routinePath = (id: string) => `/api/autopilots/${encodeURIComponent(id)}`;
export const pageParams = (page: number) => `limit=20&offset=${page * 20}`;
