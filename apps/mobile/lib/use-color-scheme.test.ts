// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";

const theme = vi.hoisted(() => ({
  read: vi.fn(), write: vi.fn(), set: vi.fn(), resolved: "light",
}));
vi.mock("expo-secure-store", () => ({ getItemAsync: theme.read, setItemAsync: theme.write }));
vi.mock("nativewind", () => ({
  colorScheme: { set: theme.set },
  useColorScheme: () => ({ colorScheme: theme.resolved }),
}));
vi.mock("zustand", async () => {
  const { createStore } = await import("zustand/vanilla");
  return {
    create: (initial: () => unknown) => {
      const store = createStore(initial);
      return Object.assign(() => store.getState(), store);
    },
  };
});

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  theme.resolved = "light";
});

it("reads once on root hydration and never reads or reapplies for recycled rows", async () => {
  const { hydrateThemePreference, useColorScheme, useThemePreference } = await import("./use-color-scheme");
  theme.read.mockResolvedValueOnce("dark");
  for (let i = 0; i < 100; i++) useColorScheme();
  expect(theme.read).not.toHaveBeenCalled();
  await Promise.all([hydrateThemePreference(), hydrateThemePreference()]);
  expect(useThemePreference().preference).toBe("dark");
  expect(theme.set).toHaveBeenCalledExactlyOnceWith("dark");
  theme.resolved = "dark";
  for (let i = 0; i < 100; i++) expect(useColorScheme().isDarkColorScheme).toBe(true);
  expect(theme.read).toHaveBeenCalledExactlyOnceWith("theme-preference");
  expect(theme.set).toHaveBeenCalledOnce();
});

it("keeps a Settings choice made during hydration and persists rapid taps in order", async () => {
  const { hydrateThemePreference, useThemePreference } = await import("./use-color-scheme");
  theme.read.mockResolvedValueOnce("light");
  const hydration = hydrateThemePreference();
  const { setPreference } = useThemePreference();
  setPreference("dark");
  setPreference("system");
  await hydration;
  expect(useThemePreference().preference).toBe("system");
  expect(theme.set.mock.calls).toEqual([["dark"], ["system"]]);
  await vi.waitFor(() => expect(theme.write.mock.calls).toEqual([
    ["theme-preference", "dark"], ["theme-preference", "system"],
  ]));
});
