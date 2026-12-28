// @vitest-environment node
import { router } from "expo-router";
import { describe, expect, it, vi } from "vitest";
import { AgentActivityRow } from "./agent-activity-row";
import { AgentHeaderBadge } from "./agent-header-badge";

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
const completed = { id: "past", agent_id: "builder", status: "completed" };

function renderHeader(os: string, active = running, all = active) {
  platform.OS = os;
  tasks.active = active;
  tasks.all = all;
  const props = { issueId: "issue-1" };
  return { row: AgentActivityRow(props), badge: AgentHeaderBadge(props) };
}

describe("issue header run status", () => {
  it("shows active agents only in the Android toolbar even with past runs", () => {
    const { row, badge } = renderHeader("android", running, [...running, completed]);
    expect(row).toBeNull();
    expect(badge!.props.accessibilityLabel).toBe("a11y.agent_working");
    const [avatars, pulse] = badge!.props.children;
    expect(avatars.props.actors).toEqual(running.map((task) => ({ type: "agent", id: task.agent_id })));
    expect(pulse.type).toBe("PulseDot");
    badge!.props.onPress();
    expect(router.push).toHaveBeenCalledWith({
      pathname: "/[workspace]/issue/[id]/runs",
      params: { workspace: "acme", id: "issue-1" },
    });
  });

  it("switches from the toolbar to history after the last Android run ends", () => {
    expect(renderHeader("android", [running[0]]).row).toBeNull();
    const { row, badge } = renderHeader("android", [], [completed]);
    expect(badge).toBeNull();
    const [button] = row!.props.children;
    expect(button.props.children[0].props.count).toBe(1);
    expect(renderHeader("android", [])).toEqual({ row: null, badge: null });
  });

  it("keeps inline cards for each active run on iOS", () => {
    const { row } = renderHeader("ios");
    const [button, cards] = row!.props.children;
    expect(button.props.children[0].props.actors).toHaveLength(2);
    expect(cards).toMatchObject(running.map((task) => ({ type: "RunActivity", props: { task } })));
  });
});
