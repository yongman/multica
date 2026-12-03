import { z, type ZodType } from "zod";
import { api, ApiError } from "@/data/api";
import { getServerConfig } from "@/data/server-config-store";
import { currentSessionEpoch, sessionEpochChanged } from "@/data/session-epoch";
import { PushConfigSchema, PushTargetSchema, type Registration } from "./schemas";
import { taskPush } from "./native";

// A build deliberately trusts ONE relay/upstream pair. Never accept an origin
// from FCM, a deep link, a server response, or an editable settings field.
const relayUrl = process.env.EXPO_PUBLIC_PUSH_RELAY_URL ?? "";
const upstreamUrl = process.env.EXPO_PUBLIC_PUSH_UPSTREAM_URL ?? "";
export function trustedRelayUrl(): string {
  const parsed = z.url().safeParse(relayUrl);
  if (!parsed.success || new URL(relayUrl).protocol !== "https:" ||
      new URL(relayUrl).username || new URL(relayUrl).password ||
      new URL(relayUrl).search || new URL(relayUrl).hash ||
      new URL(relayUrl).pathname !== "/") {
    throw new Error("No trusted relay for this backend");
  }
  return relayUrl.replace(/\/+$/, "");
}
export function pushRelayUrl(): string {
  const url = trustedRelayUrl();
  if (!upstreamUrl || getServerConfig().apiUrl.replace(/\/+$/, "") !== upstreamUrl.replace(/\/+$/, "")) {
    throw new Error("No trusted relay for this backend");
  }
  return url;
}

const NativeReplySchema = z.object({ status: z.number().int().min(100).max(599), body: z.string() });
async function nativeRequest(input: { origin: string; upstream?: string; path: string; method: string; token?: string; body?: string }) {
  if (!taskPush) throw new ApiError("Native push relay transport unavailable", 0);
  return NativeReplySchema.parse(JSON.parse(await taskPush.relayRequest(JSON.stringify(input))));
}

async function request<T>(path: string, schema: ZodType<T>, body?: unknown, method = "POST"): Promise<T> {
  const origin = pushRelayUrl();
  const token = api.getToken();
  const epoch = currentSessionEpoch();
  if (!token) throw new ApiError("Sign in first", 401);
  const response = await nativeRequest({
    origin, upstream: getServerConfig().apiUrl.replace(/\/+$/, ""), path, method, token,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (sessionEpochChanged(epoch)) throw new Error("Session changed");
  if (response.status < 200 || response.status >= 300) throw new ApiError("Push relay request failed", response.status);
  return schema.parse(response.status === 204 ? undefined : JSON.parse(response.body));
}

export const pushRelay = {
  revokePush: async (origin: string, body: unknown) => {
    if (origin !== trustedRelayUrl()) throw new Error("Untrusted revocation origin");
    return (await nativeRequest({ origin, path: "/v1/revoke", method: "POST", body: JSON.stringify(body) })).status;
  },
  authorize: (credential: string) => request("/v1/authorize", z.undefined(), { credential }),
  getPushConfig: () => request("/v1/config", PushConfigSchema, undefined, "GET"),
  registerPush: (input: Registration) => request("/v1/registration", z.undefined(), input, "PUT"),
  getPushTarget: (deliveryID: string, binding: Registration) => request("/v1/resolve", PushTargetSchema.nullable(), {
    delivery_id: deliveryID, installation_id: binding.installation_id,
    binding_id: binding.binding_id, generation: binding.generation, secret: binding.secret,
  }),
};
