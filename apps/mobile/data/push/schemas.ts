import { z } from "zod";

export const PushConfigSchema = z.object({
  enabled: z.boolean(),
  revocation_ticket: z.string().max(128).optional(),
  config: z.object({
    project_id: z.string().min(1),
    backend_id: z.uuid(),
    package_name: z.string().min(1),
  }).optional(),
});
export type PushConfig = z.infer<typeof PushConfigSchema>;

export const RegistrationSchema = z.object({
  installation_id: z.uuid(),
  secret: z.string().regex(/^[a-f0-9]{64}$/),
  generation: z.number().int().positive().safe(),
  binding_id: z.uuid(),
  token: z.string().min(20).max(4096),
  project_id: z.string(),
  backend_id: z.uuid(),
  package_name: z.string(),
});
export type Registration = z.infer<typeof RegistrationSchema>;

export const RevocationsSchema = z.array(RegistrationSchema.pick({
  installation_id: true, secret: true, generation: true,
}).extend({ api_url: z.url(), revocation_ticket: z.string().max(128) }));

const workspaceTarget = {
  workspace_id: z.uuid(),
  workspace: z.string().regex(/^[a-z0-9][a-z0-9-]{0,99}$/),
};
export const PushTargetSchema = z.discriminatedUnion("kind", [
  z.object({ ...workspaceTarget, kind: z.literal("issue"), issue_id: z.uuid(), comment_id: z.uuid().nullable() }),
  z.object({ ...workspaceTarget, kind: z.literal("chat"), chat_session_id: z.uuid(), message_id: z.uuid() }),
]);
export type PushTarget = z.infer<typeof PushTargetSchema>;

export const TapSchema = z.object({
  v: z.literal("1"),
  delivery_id: z.uuid(),
  binding_id: z.uuid(),
  backend_id: z.uuid(),
  generation: z.string().regex(/^\d+$/),
  expires_at: z.string().regex(/^\d+$/),
});
export type PushTap = z.infer<typeof TapSchema>;

export function validTap(raw: string, registration: Registration, now = Date.now()): PushTap | null {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  const parsed = TapSchema.safeParse(value);
  if (!parsed.success) return null;
  const tap = parsed.data;
  const expiry = Number(tap.expires_at) * 1000;
  if (tap.backend_id !== registration.backend_id || tap.binding_id !== registration.binding_id ||
      Number(tap.generation) !== registration.generation || expiry <= now || expiry > now + 3600_000) return null;
  return tap;
}
