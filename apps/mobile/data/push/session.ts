import { create } from "zustand";
import { api } from "@/data/api";
import { getServerConfig } from "@/data/server-config-store";
import { currentSessionEpoch, sessionEpochChanged } from "@/data/session-epoch";
import { taskPush } from "./native";
import { RegistrationSchema, RevocationsSchema, validTap, type Registration } from "./schemas";

export type PushStatus = "unavailable" | "unconfigured" | "google_services" | "permission" |
  "channel" | "off" | "server_disabled" | "mismatch" | "registering" | "registered" | "error";
export const usePushStatus = create<{ status: PushStatus }>(() => ({ status: "off" }));

function status(value: PushStatus) { usePushStatus.setState({ status: value }); }
let registration: Registration | null = null;
let inFlight: Promise<void> | null = null;
let rerun = false;
let desiredUser: string | null = null;

export async function flushPushRevocations(): Promise<void> {
  if (!taskPush) return;
  const pending = RevocationsSchema.parse(JSON.parse(taskPush.revocations()));
  for (const item of pending) {
    // These requests intentionally have no account token or current-server
    // headers. Each saved capability is sent only to its original API.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const { api_url, ...body } = item;
      const response = await fetch(`${api_url}/api/mobile-push/revoke`, {
        method: "POST", credentials: "omit", signal: controller.signal,
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      // A newer binding supersedes an older revoke, hence 409 is settled.
      if (response.ok || response.status === 409) taskPush.ackRevoke(api_url, item.generation);
    } catch { /* Persisted native tombstones retry on resume/reconnect. */ }
    finally { clearTimeout(timer); }
  }
}

export function clearPushSession(): void {
  registration = null;
  desiredUser = null;
}

async function reconcile(userID: string): Promise<void> {
  const at = currentSessionEpoch();
  const current = () => !sessionEpochChanged(at);
  if (!taskPush) { status("unavailable"); return; }
  const native = taskPush.status();
  if (!native.configured) { status("unconfigured"); return; }
  if (!native.google_services) { status("google_services"); return; }
  if (!native.permission) { taskPush.retire(); status("permission"); return; }
  if (!native.channel) { taskPush.retire(); status("channel"); return; }
  if (!native.enabled) { status("off"); return; }
  try {
    status("registering");
    const server = await api.getPushConfig();
    if (!current()) return;
    if (!server.enabled || !server.config || !server.revocation_ticket) {
      taskPush.retire(); registration = null; status("server_disabled"); return;
    }
    if (server.config.project_id !== native.project_id || server.config.package_name !== native.package_name) {
      taskPush.retire(); registration = null; status("mismatch"); return;
    }
    const input = RegistrationSchema.parse(JSON.parse(await taskPush.prepare(
      userID, server.config.backend_id, getServerConfig().apiUrl, server.revocation_ticket,
    )));
    if (!current()) return;
    // Save before awaiting registration so a warm tap can be checked. Native
    // already rejects every earlier binding and generation.
    registration = input;
    await api.registerPush(input);
    if (!current()) return;
    status("registered");
  } catch {
    if (current()) status("error");
  }
}

export async function synchronizePush(userID: string): Promise<void> {
  desiredUser = userID;
  if (inFlight) { rerun = true; return inFlight; }
  inFlight = (async () => {
    do {
      rerun = false;
      if (desiredUser) await reconcile(desiredUser);
    } while (rerun && desiredUser);
  })();
  try { await inFlight; } finally { inFlight = null; }
}

export async function resolvePushTap(): Promise<{
  target: NonNullable<Awaited<ReturnType<typeof api.getPushTarget>>>;
  deliveryID: string;
} | null> {
  if (!taskPush || !registration) return null;
  const tap = validTap(taskPush.takeTap(), registration);
  if (!tap) return null;
  const at = currentSessionEpoch();
  const binding = registration;
  try {
    const target = await api.getPushTarget(tap.delivery_id);
    if (sessionEpochChanged(at) || binding !== registration || !target ||
        !validTap(JSON.stringify(tap), binding)) return null;
    return { target, deliveryID: tap.delivery_id };
  } catch { return null; }
}
