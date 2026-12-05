// @vitest-environment node
import { beforeEach, expect, it } from "vitest";
import { useProjectsViewStore } from "./projects-view-store";

beforeEach(() => useProjectsViewStore.setState(useProjectsViewStore.getInitialState()));

it("starts with no narrowing and preserves the existing updated order", () => {
  expect(useProjectsViewStore.getState()).toMatchObject({
    statusFilters: [], priorityFilters: [], sort: "updated",
  });
});

it("toggles single and multiple selections independently", () => {
  const store = useProjectsViewStore.getState();
  store.toggleStatusFilter("planned");
  store.toggleStatusFilter("in_progress");
  store.togglePriorityFilter("high");
  store.togglePriorityFilter("medium");
  store.togglePriorityFilter("low");
  expect(useProjectsViewStore.getState()).toMatchObject({
    statusFilters: ["planned", "in_progress"], priorityFilters: ["high", "medium", "low"],
  });
  store.toggleStatusFilter("planned");
  store.togglePriorityFilter("medium");
  expect(useProjectsViewStore.getState()).toMatchObject({
    statusFilters: ["in_progress"], priorityFilters: ["high", "low"],
  });
  store.toggleStatusFilter("in_progress");
  store.togglePriorityFilter("high");
  store.togglePriorityFilter("low");
  expect(useProjectsViewStore.getState()).toMatchObject({ statusFilters: [], priorityFilters: [] });
});

it("changes sorting without losing filters and clears filters without losing sorting", () => {
  const store = useProjectsViewStore.getState();
  store.toggleStatusFilter("completed");
  store.togglePriorityFilter("none");
  store.setSort("priority");
  expect(useProjectsViewStore.getState()).toMatchObject({
    statusFilters: ["completed"], priorityFilters: ["none"], sort: "priority",
  });
  store.clearFilters();
  expect(useProjectsViewStore.getState()).toMatchObject({
    statusFilters: [], priorityFilters: [], sort: "priority",
  });
  store.setSort("updated");
  expect(useProjectsViewStore.getState().sort).toBe("updated");
});

it("keeps selections when the same workspace layout mounts again", () => {
  const store = useProjectsViewStore.getState();
  store.setWorkspace("workspace-1");
  store.toggleStatusFilter("planned");
  store.togglePriorityFilter("high");
  store.setSort("priority");
  store.setWorkspace("workspace-1");
  expect(useProjectsViewStore.getState()).toMatchObject({
    workspaceId: "workspace-1",
    statusFilters: ["planned"], priorityFilters: ["high"], sort: "priority",
  });
});

it("clears workspace filters across route replacement while retaining the sort preference", () => {
  const store = useProjectsViewStore.getState();
  store.setWorkspace("workspace-1");
  store.toggleStatusFilter("cancelled");
  store.togglePriorityFilter("none");
  store.setSort("priority");
  store.setWorkspace("workspace-2");
  expect(useProjectsViewStore.getState()).toMatchObject({
    workspaceId: "workspace-2",
    statusFilters: [], priorityFilters: [], sort: "priority",
  });
});
