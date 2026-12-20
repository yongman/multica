import type { IssueCreator } from "@/lib/issue-creators";
import { getServerConfig } from "./server-config-store";

const KEY_PREFIX = "multica_last_used_creator_v1_";

function storageKey(
  userId: string,
  workspaceId: string,
): string {
  const namespace = JSON.stringify([
    getServerConfig().apiUrl,
    userId,
    workspaceId,
  ]);
  return `${KEY_PREFIX}${Array.from(namespace, (char) =>
    char.charCodeAt(0).toString(16).padStart(4, "0"),
  ).join("")}`;
}

function parseCreator(value: unknown): IssueCreator | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (
    (record.type !== "agent" && record.type !== "squad") ||
    typeof record.id !== "string" ||
    record.id.length === 0
  ) {
    return null;
  }
  return { type: record.type, id: record.id };
}

export async function getLastUsedCreator(
  userId: string | null,
  workspaceId: string | null,
): Promise<IssueCreator | null> {
  if (!userId || !workspaceId) return null;
  try {
    const storage = await import("expo-secure-store");
    const raw = await storage.getItemAsync(storageKey(userId, workspaceId));
    if (raw === null) return null;
    return parseCreator(JSON.parse(raw));
  } catch {
    return null;
  }
}

export async function saveLastUsedCreator(
  userId: string | null,
  workspaceId: string | null,
  creator: IssueCreator,
): Promise<void> {
  if (!userId || !workspaceId) return;
  try {
    const storage = await import("expo-secure-store");
    await storage.setItemAsync(
      storageKey(userId, workspaceId),
      JSON.stringify(creator),
    );
  } catch {
    // A local preference must never make a successfully submitted request fail.
  }
}
