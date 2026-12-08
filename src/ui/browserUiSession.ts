import { browserUuid } from '../shared/browser-uuid.js';
import { uiSessionIdSchema } from '../contracts/ui-session.js';

const legacyTargetPrefix = 'helpra-design:orca-target:';
const legacyTargetCleanup = 'helpra-design:orca-target-cleaned';
const storageKey = 'helpra-design:ui-session';
const entryKey = 'helpra-design:ui-session-entry';
const windowNameKey = 'helpra-design:ui-session-window-name';
const browsingContextPrefix = 'helpra-design:tab:';
let session: Promise<string> | undefined;

function claim(id: string): Promise<boolean> {
  if (!navigator.locks) return Promise.resolve(false);
  return new Promise(resolve => {
    void navigator.locks.request(`${storageKey}:${id}`, { ifAvailable: true }, async (lock) => {
      resolve(Boolean(lock));
      // A cloned tab can inherit sessionStorage, but the active document owns its ID.
      if (lock) await new Promise<void>(() => {});
    }).catch(() => resolve(false));
  });
}

function removeLegacyTargets(): void {
  try {
    if (localStorage.getItem(legacyTargetCleanup)) return;
    for (let index = localStorage.length - 1; index >= 0; index--) {
      const key = localStorage.key(index);
      if (key?.startsWith(legacyTargetPrefix)) localStorage.removeItem(key);
    }
    localStorage.setItem(legacyTargetCleanup, '1');
  } catch { /* The application can run with storage disabled. */ }
}

async function initialize(): Promise<string> {
  removeLegacyTargets();
  let stored: string | null = null;
  let storedEntry: string | null = null;
  let expectedWindowName: string | null = null;
  try {
    stored = sessionStorage.getItem(storageKey);
    storedEntry = sessionStorage.getItem(entryKey);
    expectedWindowName = sessionStorage.getItem(windowNameKey);
  } catch { /* Storage may be disabled. */ }
  const previous = uiSessionIdSchema.safeParse(stored);
  const historyEntry = window.navigation?.currentEntry?.key;
  const windowName = window.name;
  const sameName = windowName !== '' && windowName === expectedWindowName;
  const generatedName = previous.success && windowName === browsingContextPrefix + previous.data;
  // Chromium duplication can copy both storage and history, but clears the browsing context name.
  // A named opener can copy storage and set the same name, so it must also prove its history.
  const continued = sameName && (historyEntry
    ? Boolean(storedEntry && window.navigation.entries().some(entry => entry.key === storedEntry))
    : !storedEntry && generatedName);
  // Without Web Locks use a new session as exclusive ownership cannot be confirmed.
  const resumed = previous.success && continued && await claim(previous.data);
  const id = resumed ? previous.data : browserUuid();
  if (!resumed) await claim(id);
  if (!windowName || generatedName && !resumed) window.name = browsingContextPrefix + id;
  try {
    sessionStorage.setItem(storageKey, id);
    sessionStorage.setItem(windowNameKey, window.name);
    if (historyEntry) sessionStorage.setItem(entryKey, historyEntry);
    else sessionStorage.removeItem(entryKey);
  } catch { /* This document still owns the ID. */ }
  return id;
}

export function browserUiSession(): Promise<string> {
  return session ??= initialize();
}
