import { useSyncExternalStore } from "react";

export type UiTheme = "dark" | "light";

const STORAGE_KEY = "helpra-design-ui-theme";
const listeners = new Set<() => void>();

export function readUiTheme(): UiTheme {
  if (typeof document !== "undefined") {
    const attr = document.documentElement.dataset.theme;
    if (attr === "light" || attr === "dark") return attr;
  }
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // Ignore storage access restrictions in sandboxed environments.
  }
  return "dark";
}

export function applyStoredUiTheme(): UiTheme {
  const theme = readUiTheme();
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = theme;
  }
  return theme;
}

export function setUiTheme(theme: UiTheme): void {
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = theme;
  }
  try {
    localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // Ignore storage access restrictions in sandboxed environments.
  }
  for (const listener of listeners) listener();
}

export function useUiTheme(): UiTheme {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    readUiTheme,
    () => "dark",
  );
}
