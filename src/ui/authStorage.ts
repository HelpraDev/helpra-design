export const TOKEN_STORAGE_KEY = "helpra-design.control-token";
const SIGN_OUT_STORAGE_KEY = "helpra-design.sign-out";

export interface TokenStorageBackend {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface AuthStorageTargets {
  session?: TokenStorageBackend | null;
  local?: TokenStorageBackend | null;
}

export interface StoredToken {
  token: string;
  persistent: boolean;
}

function defaultStorage(
  kind: "sessionStorage" | "localStorage",
): TokenStorageBackend | null {
  try {
    return globalThis[kind] ?? null;
  } catch {
    return null;
  }
}

function resolveTargets(targets?: AuthStorageTargets): {
  session: TokenStorageBackend | null;
  local: TokenStorageBackend | null;
} {
  return {
    session:
      targets && "session" in targets
        ? (targets.session ?? null)
        : defaultStorage("sessionStorage"),
    local:
      targets && "local" in targets
        ? (targets.local ?? null)
        : defaultStorage("localStorage"),
  };
}

function safeGet(storage: TokenStorageBackend | null): string | null {
  if (!storage) return null;
  try {
    const value = storage.getItem(TOKEN_STORAGE_KEY)?.trim() ?? "";
    return value || null;
  } catch {
    return null;
  }
}

function safeSet(
  storage: TokenStorageBackend | null,
  value: string,
  key = TOKEN_STORAGE_KEY,
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function safeRemove(storage: TokenStorageBackend | null, key = TOKEN_STORAGE_KEY): void {
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    /* Ignore restricted browser storage errors. */
  }
}

export function readStoredToken(
  targets?: AuthStorageTargets,
): StoredToken | null {
  const { session, local } = resolveTargets(targets);
  const sessionToken = safeGet(session);
  if (sessionToken) return { token: sessionToken, persistent: false };
  const localToken = safeGet(local);
  if (localToken) return { token: localToken, persistent: true };
  return null;
}

export function saveStoredToken(
  token: string,
  persistent: boolean,
  targets?: AuthStorageTargets,
): boolean {
  const trimmed = token.trim();
  const resolved = resolveTargets(targets);
  if (!trimmed) {
    safeRemove(resolved.session);
    safeRemove(resolved.local);
    return false;
  }
  if (persistent) {
    if (safeSet(resolved.local, trimmed)) {
      safeRemove(resolved.session);
      return true;
    }
    safeSet(resolved.session, trimmed);
    return false;
  }
  safeRemove(resolved.local);
  safeSet(resolved.session, trimmed);
  return false;
}

export function clearStoredToken(targets?: AuthStorageTargets): void {
  const { session, local } = resolveTargets(targets);
  safeRemove(session);
  safeRemove(local);
}

export function signOutStoredToken(targets?: AuthStorageTargets): void {
  const { session, local } = resolveTargets(targets);
  const remembered = safeGet(local);
  clearStoredToken({ session, local });
  if (remembered && !safeGet(local) && safeSet(local, "1", SIGN_OUT_STORAGE_KEY)) {
    // Other tabs receive the storage event even though the signal is transient.
    safeRemove(local, SIGN_OUT_STORAGE_KEY);
  }
}

export function isExplicitSignOutEvent(
  event: Pick<StorageEvent, "key" | "newValue" | "storageArea">,
  local: TokenStorageBackend | null = defaultStorage("localStorage"),
): boolean {
  return local !== null && event.storageArea === local
    && event.key === SIGN_OUT_STORAGE_KEY && event.newValue === "1" && !safeGet(local);
}

export function clearStoredTokenIfMatches(
  token: string,
  persistent: boolean,
  targets?: AuthStorageTargets,
): boolean {
  const expected = token.trim();
  if (!expected) return false;
  const resolved = resolveTargets(targets);
  const target = persistent ? resolved.local : resolved.session;
  if (safeGet(target) !== expected) return false;
  safeRemove(target);
  return true;
}

export function hasMatchingPersistentToken(
  token: string | undefined,
  targets?: AuthStorageTargets,
): boolean {
  const expected = token?.trim() ?? "";
  if (!expected) return false;
  const { local } = resolveTargets(targets);
  return safeGet(local) === expected;
}

export function isPersistentTokenClearedEvent(
  event: Pick<StorageEvent, "key" | "newValue" | "storageArea">,
  local: TokenStorageBackend | null = defaultStorage("localStorage"),
): boolean {
  if (event.storageArea !== null && local && event.storageArea !== local)
    return false;
  if (event.key !== null && event.key !== TOKEN_STORAGE_KEY) return false;
  return !(event.newValue?.trim());
}

export function isPersistentTokenChangedEvent(
  event: Pick<StorageEvent, "key" | "newValue" | "storageArea">,
  expectedToken?: string,
  local: TokenStorageBackend | null = defaultStorage("localStorage"),
): boolean {
  if (event.storageArea !== null && local && event.storageArea !== local)
    return false;
  if (event.key !== null && event.key !== TOKEN_STORAGE_KEY) return false;
  const next = event.newValue?.trim() ?? "";
  if (!next) return true;
  return expectedToken !== undefined && next !== expectedToken.trim();
}
