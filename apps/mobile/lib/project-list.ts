import type { Project, ProjectPriority, ProjectStatus } from "@multica/core/types";
import { PROJECT_PRIORITY_BARS } from "./project-status";

export type ProjectListSort = "updated" | "priority";

export interface ProjectListFilters {
  statusFilters: readonly ProjectStatus[];
  priorityFilters: readonly ProjectPriority[];
}

export function visibleProjects(
  projects: readonly Project[],
  { statusFilters, priorityFilters }: ProjectListFilters,
  sort: ProjectListSort,
): Project[] {
  return projects
    .filter((project) =>
      !project.archived_at &&
      (!statusFilters.length || statusFilters.includes(project.status)) &&
      (!priorityFilters.length || priorityFilters.includes(project.priority)),
    )
    .sort((a, b) => {
      if (sort === "priority") {
        const priority =
          (PROJECT_PRIORITY_BARS[b.priority] ?? 0) -
          (PROJECT_PRIORITY_BARS[a.priority] ?? 0);
        if (priority) return priority;
      }
      // Keep the existing newest-updated order within each priority, with
      // equal timestamps retaining the incoming list order.
      return Date.parse(b.updated_at) - Date.parse(a.updated_at) || 0;
    });
}
