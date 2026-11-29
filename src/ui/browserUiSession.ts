import { uiSessionIdSchema } from '../contracts/ui-session.js';

const storageKey = "helpra-design:ui-session";
let session: Promise<string> | undefined;

function claim(id: string): Promise<boolean> {
  if (!navigator.locks) return Promise.resolve(true);
  return new Promise((resolve, reject) => {
    void navigator.locks.request(`${storageKey}:${id}`, { ifAvailable: true }, async (lock) => {
      resolve(Boolean(lock));
      // A cloned tab can inherit sessionStorage, but the active document owns its ID.
      if (lock) await new Promise<void>(() => {});
    }).catch(reject);
  });
}

async function initialize(): Promise<string> {
  let stored: string | null = null;
  try { stored = sessionStorage.getItem(storageKey); } catch { /* Storage may be disabled. */ }
  const previous = uiSessionIdSchema.safeParse(stored);
  if (previous.success && await claim(previous.data)) return previous.data;
  const id = crypto.randomUUID();
  await claim(id);
  try { sessionStorage.setItem(storageKey, id); } catch { /* This document still owns the ID. */ }
  return id;
}

export function browserUiSession(): Promise<string> {
  return session ??= initialize();
}
