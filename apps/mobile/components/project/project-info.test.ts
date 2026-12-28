// @vitest-environment node
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { router } from "expo-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ProjectDetail from "@/app/(app)/[workspace]/project/[id]";
import { usePagedIssueSections } from "@/lib/use-paged-issue-sections";
import { ProjectInfo } from "./project-info";
import { ProjectRelatedIssues } from "./project-related-issues";

const state = vi.hoisted(() => ({
  platform: "android",
  expanded: undefined as boolean | undefined,
  project: {
    id: "alpha", title: "Alpha", description: "", priority: "high",
    lead_id: "member", issue_count: 10, resource_count: 20, archived_at: null as string | null,
  },
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useCallback: (callback: unknown) => callback,
  useState: (initial: boolean | string) => typeof initial === "boolean"
    ? [state.expanded ?? initial, (value: boolean) => { state.expanded = value; }]
    : [initial, vi.fn()],
}));
vi.mock("react-native", () => ({
  Platform: { get OS() { return state.platform; } },
  ScrollView: "ScrollView", RefreshControl: "RefreshControl", View: "View",
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: "SafeAreaView" }));
vi.mock("@expo/vector-icons", () => ({ Ionicons: "Ionicons" }));
vi.mock("expo-router", () => ({
  Stack: { Screen: "Screen" }, router: { push: vi.fn() },
  useLocalSearchParams: () => ({ workspace: "demo", id: state.project.id }),
}));
vi.mock("@tanstack/react-query", async (original) => ({
  ...await original<typeof import("@tanstack/react-query")>(),
  useQueryClient: vi.fn(),
  useQuery: ({ queryKey }: { queryKey: string[] }) =>
    queryKey[0] === "projects" ? { data: state.project } : { data: [] },
}));
vi.mock("@/data/api", () => ({ api: {} }));
vi.mock("@/data/server-config-store", () => ({ getServerConfig: vi.fn() }));
vi.mock("@/data/workspace-store", () => ({
  useWorkspaceStore: (select: (store: unknown) => unknown) =>
    select({ currentWorkspaceId: "ws", currentWorkspaceSlug: "demo" }),
}));
vi.mock("@/data/auth-store", () => ({ useAuthStore: () => "user" }));
vi.mock("@/data/mutations/projects", () => ({ useDeleteProject: vi.fn() }));
vi.mock("@/data/mutations/pins", () => ({ useCreatePin: vi.fn(), useDeletePin: vi.fn() }));
vi.mock("@/data/realtime/use-project-realtime", () => ({ useProjectRealtime: vi.fn() }));
vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (key: string) => key }) }));
vi.mock("@/lib/i18n/singleton", () => ({ i18n: {} }));
vi.mock("@/lib/use-action-sheet", () => ({ useActionSheet: () => ({}) }));
vi.mock("@/lib/theme", () => ({ THEME: { light: { mutedForeground: "#666" } } }));
vi.mock("@/lib/use-color-scheme", () => ({ useColorScheme: () => ({ colorScheme: "light" }) }));
vi.mock("@/lib/use-issue-statuses", () => ({ useIssueStatuses: () => ({ statuses: [] }) }));
vi.mock("@/lib/use-paged-issue-sections", () => ({
  usePagedIssueSections: vi.fn(() => ({
    total: 1,
    sections: [{ status: "todo", expanded: true, count: 1, data: [{ id: "issue" }] }],
  })),
}));
vi.mock("@/components/ui/collapsible", () => ({
  Collapsible: "Collapsible", CollapsibleTrigger: "Trigger", CollapsibleContent: "Content",
}));
vi.mock("@/components/ui/button", () => ({ Button: "Button" }));
vi.mock("@/components/ui/text", () => ({ Text: "Text" }));
vi.mock("@/components/ui/icon-button", () => ({ IconButton: "IconButton" }));
vi.mock("@/components/ui/tabs", () => ({ Tabs: "Tabs", TabsList: "List", TabsTrigger: "Tab" }));
vi.mock("@/components/issue/issue-row", () => ({ IssueRow: "IssueRow" }));
vi.mock("@/components/issue/issue-section-header", () => ({ IssueSectionHeader: "Header" }));
vi.mock("@/components/issue/issue-section-footer", () => ({ IssueSectionFooter: "Footer" }));
vi.mock("@/components/issue/issues-loading", () => ({ IssuesLoading: "Loading" }));
vi.mock("./project-chat", () => ({ ProjectChat: "ProjectChat" }));
vi.mock("./project-header-card", () => ({ ProjectHeaderCard: "Card" }));
vi.mock("./project-properties-section", () => ({ ProjectPropertiesSection: "Properties" }));
vi.mock("./project-resources-section", () => ({ ProjectResourcesSection: "Resources" }));

type Element = ReactElement<Record<string, any>>;
function elements(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Element["props"]>(node)) return [];
  return [node, ...elements(node.props.children)];
}

function renderDetails() {
  const screen = elements(ProjectDetail());
  const scroll = screen.find((node) => node.type === "ScrollView")!;
  const [info, issues] = scroll.props.children;
  expect(info.type).toBe(ProjectInfo);
  expect(issues.type).toBe(ProjectRelatedIssues);
  return {
    key: scroll.key,
    info: ProjectInfo(info.props) as Element,
    issues: elements(ProjectRelatedIssues(issues.props)),
  };
}

describe("project details", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.platform = "android";
    state.expanded = undefined;
    Object.assign(state.project, { id: "alpha", archived_at: null, description: "" });
  });

  it.each([
    { kind: "empty", description: "" },
    { kind: "long", description: "Long description\n".repeat(500) },
  ])(
    "keeps issue actions outside the collapsed section with a $kind description",
    ({ description }) => {
      state.project.description = description;
      const { info, issues } = renderDetails();
      expect(info.props.open).toBe(false);
      expect(info.props.children.map((child: Element) => child.type)).toEqual(["Trigger", "Content"]);
      const [trigger, content] = info.props.children;
      expect(trigger.props).toMatchObject({
        accessibilityRole: "button", accessibilityLabel: "detail.info",
        accessibilityState: { expanded: false },
      });
      expect(content.props.forceMount).not.toBe(true);
      expect(content.props.children.map((child: Element) => child.type))
        .toEqual(expect.arrayContaining(["Card", "Properties", "Resources"]));
      issues.find((node) => node.type === "Button")!.props.onPress();
      expect(router.push).toHaveBeenCalledWith({
        pathname: "/[workspace]/new-issue", params: { workspace: "demo", projectId: "alpha" },
      });
      issues.find((node) => node.type === "IssueRow")!.props.onPress();
      expect(router.push).toHaveBeenCalledWith("/demo/issue/issue");
    },
  );

  it("exposes editing and updates the disclosure state in both directions", () => {
    renderDetails().info.props.onOpenChange(true);
    const { info } = renderDetails();
    expect(info.props.open).toBe(true);
    const [trigger, content] = info.props.children;
    expect(trigger.props.accessibilityState.expanded).toBe(true);
    const [card, properties, resources] = content.props.children;
    card.props.onEdit();
    expect(router.push).toHaveBeenCalledWith("/demo/project/alpha/edit");
    properties.props.onPressPriority();
    expect(router.push).toHaveBeenCalledWith({
      pathname: "/[workspace]/project/[id]/picker/priority", params: { workspace: "demo", id: "alpha" },
    });
    expect(resources.props.projectId).toBe("alpha");
    info.props.onOpenChange(false);
    expect(renderDetails().info.props.open).toBe(false);
  });

  function expectDisclosure(expanded: boolean) {
    const { info, issues } = renderDetails();
    const [trigger] = info.props.children;
    expect(info.props.open).toBe(expanded);
    expect(trigger.props.accessibilityLabel).toBe("detail.info");
    expect(trigger.props.accessibilityState.expanded).toBe(expanded);
    expect(trigger.props.accessibilityActions).toEqual([{ name: expanded ? "collapse" : "expand" }]);
    expect(trigger.props.children[0].props.name).toBe(expanded ? "chevron-down" : "chevron-forward");
    expect(issues.find((node) => node.type === "IssueRow")?.props.issue.id).toBe("issue");
  }

  function performAction(actionName: "expand" | "collapse") {
    const [trigger] = renderDetails().info.props.children;
    trigger.props.onAccessibilityAction({ nativeEvent: { actionName } });
    expectDisclosure(actionName === "expand");
  }

  it("handles repeated accessibility requests without toggling back", () => {
    expectDisclosure(false);
    performAction("expand");
    performAction("expand");
    performAction("collapse");
    performAction("collapse");
  });

  it("updates the available accessibility action after ordinary presses", () => {
    renderDetails().info.props.onOpenChange(true);
    expectDisclosure(true);
    performAction("collapse");
    performAction("expand");
    renderDetails().info.props.onOpenChange(false);
    expectDisclosure(false);
    performAction("expand");
  });

  it("keys the scroll view by project so the disclosure resets on a switch", () => {
    const first = renderDetails();
    first.info.props.onOpenChange(true);
    expect(renderDetails().key).toBe(first.key);
    state.project.id = "beta";
    const second = renderDetails();
    expect(second.key).not.toBe(first.key);
    expect(usePagedIssueSections).toHaveBeenLastCalledWith("ws", expect.objectContaining({
      scope: expect.objectContaining({ kind: "project", project_id: "beta" }),
      sort: { field: "position", direction: "asc" },
    }), []);
  });

  it("keeps issue creation hidden for archived projects", () => {
    state.project.archived_at = "2026-01-01";
    expect(renderDetails().issues.some((node) => node.type === "Button")).toBe(false);
  });

  it("keeps project information inline on iOS", () => {
    state.platform = "ios";
    const { info } = renderDetails();
    expect(elements(info).some((node) => node.type === "Card")).toBe(true);
    expect(elements(info).some((node) => node.type === "Collapsible")).toBe(false);
  });
});
