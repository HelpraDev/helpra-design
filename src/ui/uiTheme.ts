import { useSyncExternalStore } from "react";
import { motion, reducedMotionQuery } from './motion.js';

export type UiTheme = "dark" | "light";

const STORAGE_KEY = "helpra-design-ui-theme";
const listeners = new Set<() => void>();
let transitionTimer: ReturnType<typeof setTimeout> | undefined;

export function readUiTheme(fallback: UiTheme = "dark"): UiTheme {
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
  return fallback;
}

export function applyStoredUiTheme(fallback?: UiTheme): UiTheme {
  const theme = readUiTheme(fallback);
  if (typeof document !== 'undefined') document.documentElement.dataset.theme = theme;
  return theme;
}

export function setUiTheme(theme: UiTheme): void {
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    if (root.dataset.theme !== theme && !matchMedia(reducedMotionQuery).matches) {
      root.dataset.themeChanging = '';
      clearTimeout(transitionTimer);
      transitionTimer = setTimeout(() => delete root.dataset.themeChanging, motion.base);
    }
    root.dataset.theme = theme;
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
