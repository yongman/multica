import * as SecureStore from "expo-secure-store";
import { z } from "zod";
import { getServerConfig } from "./server-config-store";
import { currentSessionEpoch, sessionEpochChanged } from "./session-epoch";
import { useIssuesViewStore } from "./stores/issues-view-store";
import { useMyIssuesViewStore } from "./stores/my-issues-view-store";
import { useProjectsViewStore } from "./stores/projects-view-store";

const priorities = z.enum(["urgent", "high", "medium", "low", "none"]);
const issueFilters = {
  // Status keys can belong to a custom workspace workflow.
  statusFilters: z.array(z.string()).catch([]),
  priorityFilters: z.array(priorities).catch([]),
};
const issuesSchema = z.object({
  ...issueFilters,
  scope: z.enum(["all", "members", "agents"]).catch("all"),
});
const myIssuesSchema = z.object({
  ...issueFilters,
  scope: z.enum(["assigned", "created", "agents"]).catch("assigned"),
});
const projectsSchema = z.object({
  workspaceId: z.string().nullable().catch(null),
  statusFilters: z.array(z.enum([
    "planned", "in_progress", "paused", "completed", "cancelled",
  ])).catch([]),
  priorityFilters: z.array(priorities).catch([]),
  sort: z.enum(["updated", "priority"]).catch("updated"),
});
const preferencesSchema = z.object({
  issues: issuesSchema.catch(issuesSchema.parse({})),
  myIssues: myIssuesSchema.catch(myIssuesSchema.parse({})),
  projects: projectsSchema.catch(projectsSchema.parse({})),
});

let active: { key: string; epoch: number } | null = null;
let writes: Promise<void> = Promise.resolve();

function resetStores() {
  useIssuesViewStore.setState(useIssuesViewStore.getInitialState());
  useMyIssuesViewStore.setState(useMyIssuesViewStore.getInitialState());
  useProjectsViewStore.setState(useProjectsViewStore.getInitialState());
}

export function resetListPreferences(): void {
  active = null;
  resetStores();
}

/** Called before publishing the authenticated user, while routes are gated. */
export async function restoreListPreferences(userId: string): Promise<void> {
  const epoch = currentSessionEpoch();
  // Fixed-width encoding is collision-free and uses only SecureStore key characters.
  const namespace = JSON.stringify([getServerConfig().apiUrl, userId]);
  const key = `multica_list_preferences_v1_${namespace.split("")
    .map((char) => char.charCodeAt(0).toString(16).padStart(4, "0")).join("")}`;
  resetListPreferences();
  try {
    // A rapid sign-out/sign-in must read after the previous session's last save.
    await writes;
    const raw = await SecureStore.getItemAsync(key);
    if (sessionEpochChanged(epoch)) return;
    let saved: unknown = {};
    try {
      saved = raw === null ? {} : JSON.parse(raw);
    } catch {
      // Invalid local preferences use the same defaults as a fresh install.
    }
    const parsed = preferencesSchema.safeParse(saved);
    if (parsed.success) {
      useIssuesViewStore.setState(parsed.data.issues);
      useMyIssuesViewStore.setState(parsed.data.myIssues);
      useProjectsViewStore.setState(parsed.data.projects);
    }
    active = { key, epoch };
  } catch {
    // A failed read must not enable writes that overwrite unread preferences.
    console.warn("Unable to restore list preferences");
  }
}

function saveListPreferences() {
  if (!active || sessionEpochChanged(active.epoch)) return;
  const { key } = active;
  // Parsing also strips actions and any future transient store fields.
  const value = JSON.stringify(preferencesSchema.parse({
    issues: useIssuesViewStore.getState(),
    myIssues: useMyIssuesViewStore.getState(),
    projects: useProjectsViewStore.getState(),
  }));
  writes = writes
    .then(() => SecureStore.setItemAsync(key, value))
    .catch(() => { console.warn("Unable to save list preferences"); });
}

/** Keep workspace transitions in the layout, including tabs never mounted. */
export function setListPreferencesWorkspace(workspaceId: string): void {
  const previousId = useProjectsViewStore.getState().workspaceId;
  if (previousId === workspaceId) return;
  const previousActive = active;
  active = null;
  if (previousId !== null) {
    useIssuesViewStore.getState().clearFilters();
    useMyIssuesViewStore.getState().clearFilters();
  }
  useProjectsViewStore.getState().setWorkspace(workspaceId);
  active = previousActive;
  saveListPreferences();
}

useIssuesViewStore.subscribe(saveListPreferences);
useMyIssuesViewStore.subscribe(saveListPreferences);
useProjectsViewStore.subscribe(saveListPreferences);
