// @vitest-environment node
import { Children } from "react";
import { router } from "expo-router";
import { describe, expect, it, vi } from "vitest";
import { AgentActivityRow } from "./agent-activity-row";

const platform = vi.hoisted(() => ({ OS: "android" }));
vi.mock("react-native", () => ({ Platform: platform, Pressable: "Pressable", View: "View" }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useMemo: (create: () => unknown) => create(),
}));
vi.mock("expo-router", () => ({ router: { push: vi.fn() } }));
vi.mock("@expo/vector-icons", () => ({ Ionicons: "Ionicons" }));
vi.mock("@/components/ui/text", () => ({ Text: "Text" }));
vi.mock("@/components/ui/avatar-stack", () => ({ AvatarStack: "AvatarStack" }));
vi.mock("@/components/ui/pulse-dot", () => ({ PulseDot: "PulseDot" }));
vi.mock("./run-activity", () => ({ RunActivity: "RunActivity" }));
vi.mock("@/lib/use-color-scheme", () => ({ useColorScheme: () => ({ colorScheme: "light" }) }));
vi.mock("@/lib/theme", () => ({ THEME: { light: { mutedForeground: "#555" } } }));
vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (key: string) => key }) }));
vi.mock("@/data/workspace-store", () => ({
  useWorkspaceStore: (select: (state: unknown) => unknown) => select({ currentWorkspaceSlug: "acme" }),
}));
vi.mock("@/data/queries/issues", () => ({
  issueActiveTasksOptions: () => "active",
  issueTasksOptions: () => "all",
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: (key: "active" | "all") => ({ data: tasks[key] }),
}));

const running = [
  { id: "one", agent_id: "builder", status: "running" },
  { id: "two", agent_id: "tester", status: "running" },
];
const tasks = { active: running, all: running };

function renderRow(os: string, active = running, all = active) {
  platform.OS = os;
  tasks.active = active;
  tasks.all = all;
  return AgentActivityRow({ issueId: "issue-1" });
}

describe("issue header run status", () => {
  it("shows one Android status button for all active agents and opens Agent Runs", () => {
    const row = renderRow("android")!;
    expect(Children.toArray(row.props.children)).toHaveLength(1);
    const [button] = row.props.children;
    expect(button.type).toBe("Pressable");
    const [content] = button.props.children;
    const [avatars, pulse, label] = content.type(content.props).props.children;
    expect(avatars.props.actors).toEqual(running.map((task) => ({ type: "agent", id: task.agent_id })));
    expect(pulse.type).toBe("PulseDot");
    expect(label.props.children).toBe("runs.working");
    button.props.onPress();
    expect(router.push).toHaveBeenCalledWith({
      pathname: "/[workspace]/issue/[id]/runs",
      params: { workspace: "acme", id: "issue-1" },
    });
  });

  it("shows history after the last run ends and leaves no row for an empty issue", () => {
    const row = renderRow("android", [], [{ ...running[0], status: "completed" }])!;
    const [button] = row.props.children;
    expect(button.props.children[0].props.count).toBe(1);
    expect(renderRow("android", [])).toBeNull();
  });

  it("keeps inline cards for each active run on iOS", () => {
    const [, cards] = renderRow("ios")!.props.children;
    expect(cards).toMatchObject(running.map((task) => ({ type: "RunActivity", props: { task } })));
  });
});
