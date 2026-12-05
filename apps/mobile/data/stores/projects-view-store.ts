import { create } from "zustand";
import type { ProjectPriority, ProjectStatus } from "@multica/core/types";
import type { ProjectListFilters, ProjectListSort } from "@/lib/project-list";

interface ProjectsViewState extends ProjectListFilters {
  workspaceId: string | null;
  setWorkspace: (workspaceId: string) => void;
  sort: ProjectListSort;
  setSort: (sort: ProjectListSort) => void;
  toggleStatusFilter: (status: ProjectStatus) => void;
  togglePriorityFilter: (priority: ProjectPriority) => void;
  clearFilters: () => void;
}

// Like the issue view stores, preferences survive navigation and refresh in
// memory. Workspace changes clear filters while retaining the chosen sort.
export const useProjectsViewStore = create<ProjectsViewState>((set) => ({
  workspaceId: null,
  statusFilters: [],
  priorityFilters: [],
  sort: "updated",
  // Route replacement can remount the workspace layout, so the previous
  // identity belongs in the store rather than a component ref.
  setWorkspace: (workspaceId) =>
    set((state) => state.workspaceId === workspaceId
      ? state
      : { workspaceId, statusFilters: [], priorityFilters: [] }),
  setSort: (sort) => set({ sort }),
  toggleStatusFilter: (status) =>
    set((state) => ({
      statusFilters: state.statusFilters.includes(status)
        ? state.statusFilters.filter((value) => value !== status)
        : [...state.statusFilters, status],
    })),
  togglePriorityFilter: (priority) =>
    set((state) => ({
      priorityFilters: state.priorityFilters.includes(priority)
        ? state.priorityFilters.filter((value) => value !== priority)
        : [...state.priorityFilters, priority],
    })),
  clearFilters: () => set({ statusFilters: [], priorityFilters: [] }),
}));
