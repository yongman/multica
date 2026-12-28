import * as SecureStore from "expo-secure-store";
import { colorScheme as nativeScheme, useColorScheme as useNativewindColorScheme } from "nativewind";
import { create } from "zustand";

const STORAGE_KEY = "theme-preference";
export type ThemePreference = "light" | "dark" | "system";

// Null until either the initial read or an explicit Settings choice wins.
const usePreference = create<ThemePreference | null>(() => null);
let hydration: Promise<void> | undefined;
let pendingWrite = Promise.resolve();

function applyPreference(next: ThemePreference) {
  const current = usePreference.getState();
  if ((current ?? "system") !== next) nativeScheme.set(next);
  usePreference.setState(next);
}

/** Called by the app root. Recycled cells only read the resolved scheme. */
export function hydrateThemePreference() {
  hydration ??= SecureStore.getItemAsync(STORAGE_KEY).then((saved) => {
    if (usePreference.getState() !== null) return;
    if (saved === "light" || saved === "dark" || saved === "system") applyPreference(saved);
  }).catch(() => {
    // Storage can be unavailable at launch. Keep following the OS.
  });
  return hydration;
}

function setPreference(next: ThemePreference) {
  applyPreference(next);
  // Serialize fast successive changes so the last tap is persisted last.
  pendingWrite = pendingWrite.then(() => SecureStore.setItemAsync(STORAGE_KEY, next))
    .catch(() => { /* Keep the in-memory preference. */ });
}

export function useThemePreference() {
  return { preference: usePreference() ?? "system", setPreference };
}

export function useColorScheme() {
  const { colorScheme } = useNativewindColorScheme();
  return {
    colorScheme: colorScheme ?? "light",
    isDarkColorScheme: colorScheme === "dark",
  };
}
