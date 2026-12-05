// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { Project, ProjectPriority, ProjectStatus } from "@multica/core/types";
import { visibleProjects, type ProjectListFilters } from "./project-list";

function project(
  id: string,
  priority: ProjectPriority,
  status: ProjectStatus,
  updated_at = "2026-01-01T00:00:00Z",
): Project {
  return {
    id, priority, status, updated_at,
    workspace_id: "workspace-1", title: id, description: null, icon: null,
    lead_type: null, lead_id: null, start_date: null, due_date: null,
    created_at: updated_at, issue_count: 0, done_count: 0, resource_count: 0,
  };
}

const projects: Project[] = [
  project("low", "low", "paused", "2026-01-05T00:00:00Z"),
  project("unset", "none", "planned", "2026-01-06T00:00:00Z"),
  project("medium", "medium", "completed", "2026-01-03T00:00:00Z"),
  project("urgent", "urgent", "in_progress", "2026-01-02T00:00:00Z"),
  project("high-old", "high", "planned"),
  project("cancelled", "high", "cancelled", "2026-01-07T00:00:00Z"),
  project("high-new", "high", "in_progress", "2026-01-04T00:00:00Z"),
  { ...project("archived", "urgent", "planned"), archived_at: "2026-01-08T00:00:00Z" },
];
const all: ProjectListFilters = { statusFilters: [], priorityFilters: [] };
const ids = (rows: Project[]) => rows.map((p) => p.id);

describe("visibleProjects", () => {
  it("keeps all non-archived projects, including cancelled and unset, newest first by default", () => {
    expect(ids(visibleProjects(projects, all, "updated"))).toEqual([
      "cancelled", "unset", "low", "high-new", "medium", "urgent", "high-old",
    ]);
  });

  it.each([
    [["planned"], ["unset", "high-old"]],
    [["planned", "in_progress"], ["unset", "high-new", "urgent", "high-old"]],
    [["planned", "in_progress", "paused", "completed"], ["unset", "low", "high-new", "medium", "urgent", "high-old"]],
    [["cancelled"], ["cancelled"]],
  ] as [ProjectStatus[], string[]][])("unions project statuses %j", (statusFilters, expected) => {
    expect(ids(visibleProjects(projects, { ...all, statusFilters }, "updated"))).toEqual(expected);
  });

  it.each([
    [["high"], ["cancelled", "high-new", "high-old"]],
    [["high", "medium", "low"], ["cancelled", "low", "high-new", "medium", "high-old"]],
    [["urgent"], ["urgent"]],
    [["none"], ["unset"]],
  ] as [ProjectPriority[], string[]][])("unions priorities %j and keeps unset explicit", (priorityFilters, expected) => {
    expect(ids(visibleProjects(projects, { ...all, priorityFilters }, "updated"))).toEqual(expected);
  });

  it("intersects both dimensions and composes with semantic priority sorting", () => {
    expect(ids(visibleProjects(projects, {
      statusFilters: ["planned", "paused", "in_progress"],
      priorityFilters: ["low", "medium", "high"],
    }, "priority"))).toEqual(["high-new", "high-old", "low"]);
  });

  it("returns no matches for disjoint conditions", () => {
    expect(visibleProjects(projects, {
      statusFilters: ["completed"], priorityFilters: ["urgent"],
    }, "priority")).toEqual([]);
    expect(visibleProjects([], all, "updated")).toEqual([]);
  });

  it("sorts urgent through low by meaning, leaves unset last, and uses the existing order for ties", () => {
    expect(ids(visibleProjects(projects, all, "priority"))).toEqual([
      "urgent", "cancelled", "high-new", "high-old", "medium", "low", "unset",
    ]);
  });

  it("preserves input order for equal priority and timestamps without alphabetic tie-breaking", () => {
    const tied = [
      project("z", "high", "planned"),
      project("a", "high", "planned"),
      project("m", "high", "planned"),
    ];
    expect(ids(visibleProjects(tied, all, "priority"))).toEqual(["z", "a", "m"]);
  });

  it("treats future priorities as unranked without breaking the list", () => {
    const future = { ...project("future", "none", "planned"), priority: "future" } as unknown as Project;
    expect(ids(visibleProjects([future, projects[0]!], all, "priority"))).toEqual(["low", "future"]);
  });

  it("reapplies filters and sorting to refreshed data without mutating the query cache", () => {
    const input = Object.freeze(projects.map((row) => Object.freeze({ ...row })));
    const filters: ProjectListFilters = { statusFilters: ["planned"], priorityFilters: ["high"] };
    expect(ids(visibleProjects(input, filters, "priority"))).toEqual(["high-old"]);

    const refreshed = input.map((row) =>
      row.id === "high-old" ? { ...row, status: "cancelled" as const } : row,
    );
    expect(visibleProjects(refreshed, filters, "priority")).toEqual([]);
    expect(input[4]!.status).toBe("planned");
    expect(ids([...input])).toEqual(ids(projects));
  });
});
