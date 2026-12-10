// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as SecureStore from "expo-secure-store";

const disk = vi.hoisted(() => ({
  values: new Map<string, string>(),
  read: null as null | (() => Promise<string | null>),
  write: null as null | (() => Promise<void>),
}));
vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(async (key: string) =>
    disk.read ? disk.read() : disk.values.get(key) ?? null),
  setItemAsync: vi.fn(async (key: string, value: string) => {
    await disk.write?.();
    disk.values.set(key, value);
  }),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function load(userId = "user-a", apiUrl = "https://a.example.test/proxy") {
  const config = await import("./server-config-store");
  config.useServerConfigStore.setState({ config: { apiUrl, webUrl: apiUrl } });
  const preferences = await import("./list-preferences");
  const issues = (await import("./stores/issues-view-store")).useIssuesViewStore;
  const myIssues = (await import("./stores/my-issues-view-store")).useMyIssuesViewStore;
  const projects = (await import("./stores/projects-view-store")).useProjectsViewStore;
  const restored = preferences.restoreListPreferences(userId);
  return { ...preferences, issues, myIssues, projects, restored };
}

function saved() {
  return JSON.parse([...disk.values.values()][0] ?? "{}");
}

async function selectPreferences() {
  const stores = await load();
  await stores.restored;
  stores.setListPreferencesWorkspace("workspace-a");
  stores.issues.getState().setScope("members");
  stores.issues.getState().toggleStatusFilter("custom-review");
  stores.issues.getState().togglePriorityFilter("urgent");
  stores.myIssues.getState().setScope("created");
  stores.myIssues.getState().toggleStatusFilter("todo");
  stores.myIssues.getState().togglePriorityFilter("high");
  stores.projects.getState().toggleStatusFilter("planned");
  stores.projects.getState().toggleStatusFilter("in_progress");
  stores.projects.getState().togglePriorityFilter("medium");
  stores.projects.getState().setSort("priority");
  await vi.waitFor(() => expect(saved().projects?.sort).toBe("priority"));
  return stores;
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  disk.values.clear();
  disk.read = null;
  disk.write = null;
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it("uses existing defaults and does not write while restoring a fresh install", async () => {
  const stores = await load();
  await stores.restored;
  expect(stores.issues.getState()).toMatchObject({
    scope: "all", statusFilters: [], priorityFilters: [],
  });
  expect(stores.myIssues.getState()).toMatchObject({
    scope: "assigned", statusFilters: [], priorityFilters: [],
  });
  expect(stores.projects.getState()).toMatchObject({
    workspaceId: null, sort: "updated", statusFilters: [], priorityFilters: [],
  });
  expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
  expect(vi.mocked(SecureStore.getItemAsync).mock.calls[0][0]).toMatch(/^[\w.-]+$/);
});

it("restores both issue lists, custom status keys and project sorting after a cold start", async () => {
  await selectPreferences();
  const snapshot = saved();
  vi.resetModules();
  const stores = await load();
  await stores.restored;
  const writesBeforeMount = vi.mocked(SecureStore.setItemAsync).mock.calls.length;
  stores.setListPreferencesWorkspace("workspace-a");
  expect(stores.issues.getState()).toMatchObject({
    scope: "members", statusFilters: ["custom-review"], priorityFilters: ["urgent"],
  });
  expect(stores.myIssues.getState()).toMatchObject({
    scope: "created", statusFilters: ["todo"], priorityFilters: ["high"],
  });
  expect(stores.projects.getState()).toMatchObject({
    workspaceId: "workspace-a", statusFilters: ["planned", "in_progress"],
    priorityFilters: ["medium"], sort: "priority",
  });
  expect(SecureStore.setItemAsync).toHaveBeenCalledTimes(writesBeforeMount);
  expect(saved()).toEqual(snapshot);
  expect(stores.issues.getState().toggleStatusFilter).toBeTypeOf("function");
});

it("persists clearing filters while keeping scope and project sorting", async () => {
  const original = await selectPreferences();
  original.issues.getState().clearFilters();
  original.myIssues.getState().clearFilters();
  original.projects.getState().clearFilters();
  await vi.waitFor(() => expect(saved().projects?.statusFilters).toEqual([]));
  vi.resetModules();
  const stores = await load();
  await stores.restored;
  stores.setListPreferencesWorkspace("workspace-a");
  for (const store of [stores.issues, stores.myIssues, stores.projects]) {
    expect(store.getState()).toMatchObject({ statusFilters: [], priorityFilters: [] });
  }
  expect(stores.issues.getState().scope).toBe("members");
  expect(stores.myIssues.getState().scope).toBe("created");
  expect(stores.projects.getState().sort).toBe("priority");
});

it("clears every list on workspace changes, including lists never mounted", async () => {
  await selectPreferences();
  vi.resetModules();
  const stores = await load();
  await stores.restored;
  stores.setListPreferencesWorkspace("workspace-b");
  for (const store of [stores.issues, stores.myIssues, stores.projects]) {
    expect(store.getState()).toMatchObject({ statusFilters: [], priorityFilters: [] });
  }
  expect(stores.issues.getState().scope).toBe("members");
  expect(stores.myIssues.getState().scope).toBe("created");
  expect(stores.projects.getState().sort).toBe("priority");
  await vi.waitFor(() => expect(saved().projects?.workspaceId).toBe("workspace-b"));
  stores.setListPreferencesWorkspace("workspace-a");
  expect(stores.issues.getState().statusFilters).toEqual([]);
  await vi.waitFor(() => expect(saved().projects?.workspaceId).toBe("workspace-a"));
});

it.each([
  ["user-b", "https://a.example.test/proxy"],
  ["user-a", "https://b.example.test/proxy"],
])("isolates preferences for account %s and server %s", async (userId, apiUrl) => {
  await selectPreferences();
  const other = await load(userId, apiUrl);
  await other.restored;
  other.setListPreferencesWorkspace("workspace-a");
  expect(other.issues.getState().statusFilters).toEqual([]);
  expect(other.myIssues.getState().scope).toBe("assigned");
  expect(other.projects.getState().sort).toBe("updated");
  other.projects.getState().setSort("priority");
  await vi.waitFor(() => expect(disk.values.size).toBe(2));
  const original = await load();
  await original.restored;
  expect(original.issues.getState().statusFilters).toEqual(["custom-review"]);
  expect(original.myIssues.getState().scope).toBe("created");
  expect(original.projects.getState().statusFilters).toEqual(["planned", "in_progress"]);
});

it("waits for asynchronous hydration without overwriting saved preferences with defaults", async () => {
  await selectPreferences();
  const snapshot = JSON.stringify(saved());
  const read = deferred<string | null>();
  disk.read = () => read.promise;
  const calls = vi.mocked(SecureStore.setItemAsync).mock.calls.length;
  const stores = await load();
  expect(stores.issues.getState().statusFilters).toEqual([]);
  expect(SecureStore.setItemAsync).toHaveBeenCalledTimes(calls);
  read.resolve(snapshot);
  await stores.restored;
  stores.setListPreferencesWorkspace("workspace-a");
  expect(stores.issues.getState().statusFilters).toEqual(["custom-review"]);
  expect(SecureStore.setItemAsync).toHaveBeenCalledTimes(calls);
});

it("does not restore a delayed read after logout invalidates the session", async () => {
  await selectPreferences();
  const snapshot = JSON.stringify(saved());
  const read = deferred<string | null>();
  disk.read = () => read.promise;
  const stores = await load();
  const { invalidateSessionEpoch } = await import("./session-epoch");
  invalidateSessionEpoch();
  stores.resetListPreferences();
  const calls = vi.mocked(SecureStore.setItemAsync).mock.calls.length;
  read.resolve(snapshot);
  await stores.restored;
  expect(stores.issues.getState().statusFilters).toEqual([]);
  expect(stores.projects.getState().sort).toBe("updated");
  stores.issues.getState().togglePriorityFilter("low");
  expect(SecureStore.setItemAsync).toHaveBeenCalledTimes(calls);
});

it("serializes rapid changes and reads after the last pending save", async () => {
  const write = deferred<void>();
  disk.write = () => write.promise;
  const stores = await load();
  await stores.restored;
  stores.setListPreferencesWorkspace("workspace-a");
  await vi.waitFor(() => expect(SecureStore.setItemAsync).toHaveBeenCalledTimes(1));
  stores.projects.getState().setSort("priority");
  stores.projects.getState().toggleStatusFilter("completed");
  stores.projects.getState().clearFilters();
  const restore = stores.restoreListPreferences("user-a");
  expect(SecureStore.setItemAsync).toHaveBeenCalledTimes(1);
  write.resolve();
  await restore;
  expect(stores.projects.getState()).toMatchObject({
    workspaceId: "workspace-a", sort: "priority", statusFilters: [],
  });
});

it.each(["{broken", "null", "[]"])("uses defaults for malformed stored JSON: %s", async (value) => {
  disk.read = async () => value;
  const stores = await load();
  await stores.restored;
  expect(stores.issues.getState().scope).toBe("all");
  expect(stores.projects.getState().sort).toBe("updated");
});

it("defaults missing and invalid fields without discarding valid custom statuses", async () => {
  disk.read = async () => JSON.stringify({
    issues: { scope: "unknown", statusFilters: ["custom-status"], priorityFilters: ["invalid"] },
    projects: { workspaceId: "workspace-a", sort: "obsolete", statusFilters: ["obsolete"] },
  });
  const stores = await load();
  await stores.restored;
  expect(stores.issues.getState()).toMatchObject({
    scope: "all", statusFilters: ["custom-status"], priorityFilters: [],
  });
  expect(stores.myIssues.getState().scope).toBe("assigned");
  expect(stores.projects.getState()).toMatchObject({ sort: "updated", statusFilters: [] });
});

it("keeps unread preferences intact when storage reads fail", async () => {
  disk.read = async () => { throw new Error("Storage unavailable"); };
  const stores = await load();
  await stores.restored;
  stores.setListPreferencesWorkspace("workspace-a");
  stores.projects.getState().setSort("priority");
  expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
  expect(console.warn).toHaveBeenCalledWith("Unable to restore list preferences");
});

it("recovers the write queue after storage rejects a save", async () => {
  disk.write = async () => { throw new Error("Storage unavailable"); };
  const stores = await load();
  await stores.restored;
  stores.setListPreferencesWorkspace("workspace-a");
  await vi.waitFor(() =>
    expect(console.warn).toHaveBeenCalledWith("Unable to save list preferences"));
  disk.write = null;
  stores.projects.getState().setSort("priority");
  await vi.waitFor(() => expect(saved().projects?.sort).toBe("priority"));
});
