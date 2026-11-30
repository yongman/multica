import { create } from "zustand";
import { api, ApiError } from "@/data/api";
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
let registrationEpoch = -1;
let resolvingTap = false;
let pendingTap: { raw: string; deliveryID: string; epoch: number; binding: Registration } | null = null;

function sameBinding(a: Registration | null, b: Registration): boolean {
  return a?.installation_id === b.installation_id && a.binding_id === b.binding_id &&
    a.backend_id === b.backend_id && a.generation === b.generation &&
    a.project_id === b.project_id && a.package_name === b.package_name;
}

function forgetRegistration(): void {
  registration = null;
  pendingTap = null;
}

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
  forgetRegistration();
  desiredUser = null;
}

async function reconcile(userID: string): Promise<void> {
  const at = currentSessionEpoch();
  const current = () => !sessionEpochChanged(at) && desiredUser === userID;
  if (!taskPush) { status("unavailable"); return; }
  const native = taskPush.status();
  if (!native.configured) { forgetRegistration(); status("unconfigured"); return; }
  if (!native.google_services) { forgetRegistration(); status("google_services"); return; }
  if (!native.permission) { taskPush.retire(); forgetRegistration(); status("permission"); return; }
  if (!native.channel) { taskPush.retire(); forgetRegistration(); status("channel"); return; }
  if (!native.enabled) { forgetRegistration(); status("off"); return; }
  try {
    status("registering");
    const server = await api.getPushConfig();
    if (!current()) return;
    if (!server.enabled || !server.config || !server.revocation_ticket) {
      taskPush.retire(); forgetRegistration(); status("server_disabled"); return;
    }
    if (server.config.project_id !== native.project_id || server.config.package_name !== native.package_name) {
      taskPush.retire(); forgetRegistration(); status("mismatch"); return;
    }
    const input = RegistrationSchema.parse(JSON.parse(await taskPush.prepare(
      userID, server.config.backend_id, getServerConfig().apiUrl, server.revocation_ticket,
    )));
    if (!current()) return;
    // Save before awaiting registration so a warm tap can be checked. Native
    // already rejects every earlier binding and generation.
    registration = input;
    registrationEpoch = at;
    await api.registerPush(input);
    if (!current()) return;
    status("registered");
  } catch {
    if (current()) status("error");
  }
}

export async function synchronizePush(userID: string): Promise<void> {
  if (desiredUser !== userID || sessionEpochChanged(registrationEpoch)) forgetRegistration();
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
  if (!taskPush || !registration || resolvingTap || sessionEpochChanged(registrationEpoch)) return null;
  const raw = taskPush.peekTap();
  const tap = validTap(raw, registration);
  if (!tap) {
    taskPush.ackTap(raw);
    pendingTap = null;
    return null;
  }
  const at = currentSessionEpoch();
  const binding = registration;
  const pending = { raw, deliveryID: tap.delivery_id, epoch: at, binding };
  pendingTap = pending;
  resolvingTap = true;
  const current = () => !sessionEpochChanged(at) && sameBinding(registration, binding) &&
    pendingTap === pending && taskPush?.peekTap() === raw && !!validTap(raw, binding);
  try {
    const target = await api.getPushTarget(tap.delivery_id);
    if (!current()) {
      taskPush.ackTap(raw);
      if (pendingTap === pending) pendingTap = null;
      return null;
    }
    if (!target) { acknowledgePushTap(tap.delivery_id); return null; }
    return { target, deliveryID: tap.delivery_id };
  } catch (error) {
    // Network failures, timeouts, throttling and server errors retry on the next
    // resume/reconnect. Definitive client errors cannot authorize navigation.
    if (!current() || (error instanceof ApiError && error.status >= 400 && error.status < 500 &&
        ![408, 425, 429].includes(error.status))) {
      taskPush.ackTap(raw);
      if (pendingTap === pending) pendingTap = null;
    }
    return null;
  } finally { resolvingTap = false; }
}

/** Called only after the router has accepted the authenticated destination. */
export function acknowledgePushTap(deliveryID: string): void {
  const pending = pendingTap;
  if (!pending || pending.deliveryID !== deliveryID || sessionEpochChanged(pending.epoch) ||
      !sameBinding(registration, pending.binding)) return;
  taskPush?.ackTap(pending.raw);
  pendingTap = null;
}
