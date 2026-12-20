import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IssueCreator } from "@/lib/issue-creators";
import {
  getLastUsedCreator,
  saveLastUsedCreator,
} from "./last-used-creator";

const values = new Map<string, string>();

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(async (key: string) => values.get(key) ?? null),
  setItemAsync: vi.fn(async (key: string, value: string) => {
    values.set(key, value);
  }),
}));

beforeEach(() => {
  values.clear();
});

describe("last-used creator preference", () => {
  it("round-trips a creator within the workspace scope", async () => {
    const creator: IssueCreator = { type: "agent", id: "agent-1" };

    await saveLastUsedCreator("user-1", "workspace-1", creator);

    await expect(
      getLastUsedCreator("user-1", "workspace-1"),
    ).resolves.toEqual(creator);
    await expect(
      getLastUsedCreator("user-1", "workspace-2"),
    ).resolves.toBeNull();
  });

  it("ignores malformed saved values", async () => {
    await saveLastUsedCreator("user-1", "workspace-1", {
      type: "squad",
      id: "squad-1",
    });
    const key = [...values.keys()][0];
    values.set(key, JSON.stringify({ type: "agent" }));

    await expect(
      getLastUsedCreator("user-1", "workspace-1"),
    ).resolves.toBeNull();
  });

  it("does not require storage for an anonymous or unresolved workspace", async () => {
    await expect(
      getLastUsedCreator(null, "workspace-1"),
    ).resolves.toBeNull();
    await expect(
      saveLastUsedCreator("user-1", null, { type: "agent", id: "agent-1" }),
    ).resolves.toBeUndefined();
    expect(values).toHaveLength(0);
  });
});
