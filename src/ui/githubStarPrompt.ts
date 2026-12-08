import { z } from "zod";
import type { ServiceMode } from "../contracts/service.types.js";
import { publicSandbox } from "./publicSandbox.js";

const storageKey = "helpra-design:github-star-prompt:v1";
const testKey = "helpra-design:github-star-prompt:test";
const changeEvent = "helpra:github-star-prompt-changed";
const snoozeDuration = 14 * 24 * 60 * 60 * 1000;
const qualifyingVisits = 2;
const stateSchema = z.object({
  sessionCount: z.int().nonnegative().default(0),
  hasValueAction: z.boolean().default(false),
  dismissedPermanent: z.boolean().default(false),
  snoozeUntil: z.int().nonnegative().default(0),
  snoozeCount: z.union([z.literal(0), z.literal(1)]).default(0),
});
type PromptState = z.infer<typeof stateSchema>;
export type GitHubStarAction = "star" | "close" | "later";

function supportsPrompt(mode: ServiceMode | undefined, sandbox: boolean): boolean {
  if (sandbox || (mode !== "local" && mode !== "external") || typeof window === "undefined") return false;
  if (navigator.webdriver !== true) return true;
  try {
    return localStorage.getItem(testKey) === "true";
  } catch {
    return false;
  }
}

export function gitHubStarPromptAvailable(mode: ServiceMode | undefined, externalAdmin: boolean, sandbox = publicSandbox): boolean {
  return (mode !== "external" || externalAdmin) && supportsPrompt(mode, sandbox);
}

function readState(): PromptState | null {
  try {
    return stateSchema.parse(JSON.parse(localStorage.getItem(storageKey) ?? "{}"));
  } catch {
    return null;
  }
}

function updateState(update: (state: PromptState) => PromptState): void {
  const state = readState();
  if (!state) return;
  const next = update(state);
  if (next === state) return;
  try {
    localStorage.setItem(storageKey, JSON.stringify(next));
  } catch {
    return;
  }
  window.dispatchEvent(new Event(changeEvent));
}

export function registerGitHubStarVisit(): void {
  try {
    if (sessionStorage.getItem(storageKey)) return;
    sessionStorage.setItem(storageKey, "seen");
  } catch {
    return;
  }
  updateState(state => state.sessionCount < qualifyingVisits
    ? { ...state, sessionCount: state.sessionCount + 1 }
    : state);
}

export function recordGitHubStarValueAction(mode: ServiceMode | undefined): void {
  if (!supportsPrompt(mode, publicSandbox)) return;
  updateState(state => state.hasValueAction ? state : { ...state, hasValueAction: true });
}

export function dismissGitHubStarPrompt(action: GitHubStarAction): void {
  const now = Date.now();
  updateState(state => {
    if (state.dismissedPermanent) return state;
    if (action !== "later") return { ...state, dismissedPermanent: true };
    if (state.snoozeUntil > now) return state;
    if (state.snoozeCount === 1) return { ...state, dismissedPermanent: true };
    return { ...state, snoozeCount: 1, snoozeUntil: now + snoozeDuration };
  });
}

export function gitHubStarPromptStatus(): { visible: boolean; wakeAt?: number } {
  const state = readState();
  if (!state || state.dismissedPermanent) return { visible: false };
  if (state.snoozeUntil > Date.now()) return { visible: false, wakeAt: state.snoozeUntil };
  return { visible: state.hasValueAction || state.sessionCount >= qualifyingVisits };
}

export function subscribeGitHubStarPrompt(refresh: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === storageKey || event.key === null) refresh();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(changeEvent, refresh);
  window.addEventListener("focus", refresh);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(changeEvent, refresh);
    window.removeEventListener("focus", refresh);
  };
}
