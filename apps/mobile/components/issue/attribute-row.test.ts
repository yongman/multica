// @vitest-environment node
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import type { Issue } from "@multica/core/types";
import { beforeEach, expect, it, vi } from "vitest";
import { invalidateSessionEpoch } from "@/data/session-epoch";
import { AttributeRow } from "./attribute-row";
import { AttributeChip } from "./attribute-chip";
import { AndroidStatusPicker } from "./pickers/android-status-picker";
import { StatusPickerBody } from "./pickers/status-picker-body";

const state = vi.hoisted(() => ({
  platform: { OS: "android" },
  workspace: { currentWorkspaceId: "ws", currentWorkspaceSlug: "demo" },
  push: vi.fn(),
  mutate: vi.fn(),
  open: false,
  cleanup: () => {},
  blur: () => {},
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: () => [state.open, (value: boolean) => { state.open = value; }],
  useMemo: (fn: () => unknown) => fn(),
  useCallback: (fn: unknown) => fn,
  useRef: (current: unknown) => ({ current }),
  useLayoutEffect: (setup: () => () => void) => { state.cleanup = setup(); },
}));
vi.mock("react-native", () => ({
  Platform: state.platform, View: "View", Modal: "Modal", Pressable: "Pressable", ScrollView: "ScrollView",
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ left: 0, right: 0, bottom: 20 }) }));
vi.mock("expo-router", () => ({
  router: { push: state.push },
  useNavigation: () => ({
    isFocused: () => true,
    addListener: (event: string, listener: () => void) => {
      if (event === "blur") state.blur = listener;
      return vi.fn();
    },
  }),
}));
vi.mock("nativewind", () => ({ useColorScheme: () => ({ colorScheme: "light" }) }));
vi.mock("@expo/vector-icons", () => ({ Ionicons: "Ionicons" }));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({}) }));
vi.mock("@/components/ui/text", () => ({ Text: "Text" }));
vi.mock("@/components/ui/icon-button", () => ({ IconButton: "IconButton" }));
vi.mock("@/components/ui/status-icon", () => ({ StatusIcon: "StatusIcon" }));
vi.mock("@/components/ui/priority-icon", () => ({ PriorityIcon: "PriorityIcon" }));
vi.mock("@/components/ui/actor-avatar", () => ({ ActorAvatar: "ActorAvatar" }));
vi.mock("@/components/ui/project-icon", () => ({ ProjectIcon: "ProjectIcon" }));
vi.mock("@/data/use-actor-name", () => ({ useActorLookup: () => ({}) }));
vi.mock("@/data/queries/projects", () => ({ findProject: () => null, projectListOptions: () => ({}) }));
vi.mock("@/data/workspace-store", () => ({
  useWorkspaceStore: Object.assign((selector: (value: unknown) => unknown) => selector(state.workspace),
    { getState: () => state.workspace }),
}));
vi.mock("@/data/mutations/issues", () => ({
  useUpdateIssue: (id: string) => ({ mutate: (patch: object) => state.mutate(id, patch) }),
}));
vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (key: string) => key }) }));
vi.mock("@/lib/theme", () => ({ THEME: { light: {} } }));
vi.mock("@/lib/use-issue-statuses", () => ({
  useIssueStatuses: () => ({
    labelOf: (key: string) => key, colorOf: vi.fn(), iconOf: vi.fn(), categoryOf: vi.fn(),
    inCategory: (category: string) => category === "done" ? [{ key: "done" }, { key: "shipped" }] : [],
  }),
}));

type Element = ReactElement<{
  children?: ReactNode;
  onPress?: () => void;
  onRequestClose?: () => void;
  accessibilityLabel?: string;
  accessibilityRole?: string;
  accessibilityState?: { checked: boolean };
}>;

function nodes(tree: ReactNode): Element[] {
  return Children.toArray(tree).flatMap((child): Element[] => {
    if (!isValidElement<Element["props"]>(child)) return [];
    return [child, ...nodes(child.props.children)];
  });
}

function render(node: Element) {
  return (node.type as (props: unknown) => Element)(node.props);
}

function chip(readOnly = false) {
  const issue = { id: "issue", status: "in_review", priority: "none" } as Issue;
  const status = AttributeRow({ issue, readOnly }).props.children[0] as Element;
  const children = nodes(render(status));
  return {
    trigger: render(children.find((child) => child.type === AttributeChip)!),
    picker: children.find((child) => child.type === AndroidStatusPicker),
  };
}

function open() {
  const trigger = chip().trigger;
  expect(trigger.props.accessibilityRole).toBe("button");
  trigger.props.onPress!();
  trigger.props.onPress!();
  const modal = render(chip().picker!);
  expect(modal.type).toBe("Modal");
  expect(state.push).not.toHaveBeenCalled();
  const rows = nodes(render(nodes(modal).find((child) => child.type === StatusPickerBody)!));
  const option = (key: string) => rows.find((row) => row.props.accessibilityLabel === key)!.props;
  return { modal, option };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.open = false;
  state.platform.OS = "android";
  state.workspace.currentWorkspaceId = "ws";
});

it.each(["done", "shipped"])("opens the local status list and commits %s once", (next) => {
  const { option } = open();
  expect(option("in_review")).toMatchObject({ accessibilityRole: "radio", accessibilityState: { checked: true } });
  expect(option(next).accessibilityState?.checked).toBe(false);
  option(next).onPress!();
  option(next).onPress!();
  expect(state.mutate).toHaveBeenCalledExactlyOnceWith("issue", { status: next });
  expect(chip().picker).toBeUndefined();
});

it.each(["back", "backdrop", "close", "same", "workspace", "session", "unmount", "blur"])(
  "ignores a late selection after %s", (event) => {
    const { modal, option } = open();
    if (event === "back") modal.props.onRequestClose!();
    if (event === "backdrop") nodes(modal).find((node) => node.type === "Pressable")!.props.onPress!();
    if (event === "close") nodes(modal).find((node) => node.type === "IconButton")!.props.onPress!();
    if (event === "same") option("in_review").onPress!();
    if (event === "workspace") state.workspace.currentWorkspaceId = "other";
    if (event === "session") invalidateSessionEpoch();
    if (event === "unmount") state.cleanup();
    if (event === "blur") state.blur();
    option("done").onPress!();
    expect(state.mutate).not.toHaveBeenCalled();
    if (event !== "unmount") expect(chip().picker).toBeUndefined();
  },
);

it("renders guests read-only and opens the existing iOS route", () => {
  expect(chip(true).trigger.props.onPress).toBeUndefined();
  state.platform.OS = "ios";
  chip().trigger.props.onPress!();
  expect(state.push).toHaveBeenCalledExactlyOnceWith({
    pathname: "/[workspace]/issue/[id]/picker/status", params: { workspace: "demo", id: "issue" },
  });
  expect(chip().picker).toBeUndefined();
});
