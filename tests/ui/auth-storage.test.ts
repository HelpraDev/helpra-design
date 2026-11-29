import { describe, expect, test, vi } from "vitest";
import { ApiError, isAuthRejectionError } from "../../src/ui/ApiError.js";
import {
  clearStoredToken,
  clearStoredTokenIfMatches,
  hasMatchingPersistentToken,
  isExplicitSignOutEvent,
  isPersistentTokenChangedEvent,
  isPersistentTokenClearedEvent,
  readStoredToken,
  saveStoredToken,
  signOutStoredToken,
  TOKEN_STORAGE_KEY,
  type TokenStorageBackend,
} from "../../src/ui/authStorage.js";

function memoryStorage(initial: Record<string, string> = {}): TokenStorageBackend & {
  dump(): Record<string, string>;
} {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
    dump: () => Object.fromEntries(data.entries()),
  };
}

describe("control-origin token storage", () => {
  test("saves session-only tokens in sessionStorage and clears prior localStorage copies", () => {
    const session = memoryStorage();
    const local = memoryStorage({ [TOKEN_STORAGE_KEY]: "old-persistent-key" });

    expect(saveStoredToken("  fresh-session-key  ", false, { session, local })).toBe(false);

    expect(session.dump()).toEqual({ [TOKEN_STORAGE_KEY]: "fresh-session-key" });
    expect(local.dump()).toEqual({});
    expect(readStoredToken({ session, local })).toEqual({
      token: "fresh-session-key",
      persistent: false,
    });
  });

  test("saves remembered tokens in localStorage and clears sessionStorage copies", () => {
    const session = memoryStorage({ [TOKEN_STORAGE_KEY]: "old-session-key" });
    const local = memoryStorage();

    expect(saveStoredToken("persistent-key", true, { session, local })).toBe(true);

    expect(local.dump()).toEqual({ [TOKEN_STORAGE_KEY]: "persistent-key" });
    expect(session.dump()).toEqual({});
    expect(readStoredToken({ session, local })).toEqual({
      token: "persistent-key",
      persistent: true,
    });
  });

  test("prefers sessionStorage over localStorage when both hold values", () => {
    const session = memoryStorage({ [TOKEN_STORAGE_KEY]: "tab-key" });
    const local = memoryStorage({ [TOKEN_STORAGE_KEY]: "browser-key" });

    expect(readStoredToken({ session, local })).toEqual({
      token: "tab-key",
      persistent: false,
    });
  });

  test("clearStoredToken removes tokens from both storages and blank saves clear storage", () => {
    const session = memoryStorage({ [TOKEN_STORAGE_KEY]: "tab-key" });
    const local = memoryStorage({ [TOKEN_STORAGE_KEY]: "browser-key" });

    clearStoredToken({ session, local });
    expect(session.dump()).toEqual({});
    expect(local.dump()).toEqual({});
    expect(readStoredToken({ session, local })).toBeNull();

    saveStoredToken("active-key", true, { session, local });
    saveStoredToken("   ", true, { session, local });
    expect(readStoredToken({ session, local })).toBeNull();
  });

  test("handles throwing storage backends safely and falls back to sessionStorage when localStorage fails", () => {
    const failingLocal: TokenStorageBackend = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    const session = memoryStorage();

    expect(saveStoredToken("fallback-key", true, { session, local: failingLocal })).toBe(false);
    expect(session.dump()).toEqual({ [TOKEN_STORAGE_KEY]: "fallback-key" });
    expect(readStoredToken({ session, local: failingLocal })).toEqual({
      token: "fallback-key",
      persistent: false,
    });

    expect(() => clearStoredToken({ session, local: failingLocal })).not.toThrow();
    expect(readStoredToken({ session, local: failingLocal })).toBeNull();
  });

  test("clearStoredTokenIfMatches removes only an exact matching token in the matching scope", () => {
    const session = memoryStorage({ [TOKEN_STORAGE_KEY]: "session-key" });
    const local = memoryStorage({ [TOKEN_STORAGE_KEY]: "new-valid-key" });

    // Stale persistent token must not delete a newer replacement key in localStorage.
    expect(clearStoredTokenIfMatches("old-stale-key", true, { session, local })).toBe(false);
    expect(local.dump()).toEqual({ [TOKEN_STORAGE_KEY]: "new-valid-key" });
    expect(session.dump()).toEqual({ [TOKEN_STORAGE_KEY]: "session-key" });

    // Matching persistent token deletes only localStorage, leaving sessionStorage untouched.
    expect(clearStoredTokenIfMatches("new-valid-key", true, { session, local })).toBe(true);
    expect(local.dump()).toEqual({});
    expect(session.dump()).toEqual({ [TOKEN_STORAGE_KEY]: "session-key" });

    // Matching session token deletes only sessionStorage.
    expect(clearStoredTokenIfMatches("session-key", false, { session, local })).toBe(true);
    expect(session.dump()).toEqual({});
  });

  test("hasMatchingPersistentToken checks only localStorage for an exact match", () => {
    const session = memoryStorage({ [TOKEN_STORAGE_KEY]: "session-only-key" });
    const local = memoryStorage({ [TOKEN_STORAGE_KEY]: "remembered-key" });

    expect(hasMatchingPersistentToken("remembered-key", { session, local })).toBe(true);
    expect(hasMatchingPersistentToken("other-key", { session, local })).toBe(false);
    expect(hasMatchingPersistentToken("session-only-key", { session, local })).toBe(false);
    expect(hasMatchingPersistentToken(undefined, { session, local })).toBe(false);

    local.removeItem(TOKEN_STORAGE_KEY);
    expect(hasMatchingPersistentToken("remembered-key", { session, local })).toBe(false);
  });

  test("only explicit sign-out sends a transient signal for a remembered key", () => {
    const session = memoryStorage();
    const local = memoryStorage({ [TOKEN_STORAGE_KEY]: "stale-key" });
    const writes = vi.spyOn(local, "setItem");
    clearStoredTokenIfMatches("stale-key", true, { session, local });
    expect(writes).not.toHaveBeenCalled();
    local.setItem(TOKEN_STORAGE_KEY, "remembered-key");
    writes.mockClear();

    signOutStoredToken({ session, local });

    expect(local.dump()).toEqual({});
    expect(writes).toHaveBeenCalledTimes(1);
    const reported = writes.mock.lastCall;
    if (!reported) throw new Error("Expected a sign-out storage signal");
    const [key, newValue] = reported;
    expect(newValue).not.toContain("remembered-key");
    const event = { key, newValue, storageArea: local as unknown as Storage };
    expect(isExplicitSignOutEvent(event, local)).toBe(true);
    expect(isExplicitSignOutEvent({ ...event, newValue: null }, local)).toBe(false);
    expect(isExplicitSignOutEvent({ ...event, storageArea: session as unknown as Storage }, local)).toBe(false);
    local.setItem(TOKEN_STORAGE_KEY, "new-key");
    expect(isExplicitSignOutEvent(event, local)).toBe(false);
  });

  test("identifies cross-tab persistent token clear and change events accurately", () => {
    const local = memoryStorage();
    const session = memoryStorage();

    expect(
      isPersistentTokenClearedEvent(
        { key: TOKEN_STORAGE_KEY, newValue: null, storageArea: local as unknown as Storage },
        local,
      ),
    ).toBe(true);
    expect(
      isPersistentTokenClearedEvent(
        { key: null, newValue: null, storageArea: local as unknown as Storage },
        local,
      ),
    ).toBe(true);
    expect(
      isPersistentTokenClearedEvent(
        { key: TOKEN_STORAGE_KEY, newValue: "   ", storageArea: local as unknown as Storage },
        local,
      ),
    ).toBe(true);
    expect(
      isPersistentTokenClearedEvent(
        { key: TOKEN_STORAGE_KEY, newValue: "new-key", storageArea: local as unknown as Storage },
        local,
      ),
    ).toBe(false);
    expect(
      isPersistentTokenClearedEvent(
        { key: "other-key", newValue: null, storageArea: local as unknown as Storage },
        local,
      ),
    ).toBe(false);
    expect(
      isPersistentTokenClearedEvent(
        { key: TOKEN_STORAGE_KEY, newValue: null, storageArea: session as unknown as Storage },
        local,
      ),
    ).toBe(false);

    expect(
      isPersistentTokenChangedEvent(
        { key: TOKEN_STORAGE_KEY, newValue: "replacement-key", storageArea: local as unknown as Storage },
        "old-key",
        local,
      ),
    ).toBe(true);
    expect(
      isPersistentTokenChangedEvent(
        { key: TOKEN_STORAGE_KEY, newValue: "same-key", storageArea: local as unknown as Storage },
        "same-key",
        local,
      ),
    ).toBe(false);
    expect(
      isPersistentTokenChangedEvent(
        { key: TOKEN_STORAGE_KEY, newValue: null, storageArea: local as unknown as Storage },
        "same-key",
        local,
      ),
    ).toBe(true);
  });

  test("classifies auth rejections strictly by HTTP 401/403 status regardless of envelope code", () => {
    expect(isAuthRejectionError(new ApiError("unauthorized", "Bad key", undefined, 401))).toBe(true);
    expect(isAuthRejectionError(new ApiError("forbidden", "Denied", undefined, 403))).toBe(true);
    expect(isAuthRejectionError(new ApiError("invalid_response", "Proxy 401", undefined, 401))).toBe(true);

    // Non-401/403 statuses (including 503 with an unauthorized envelope code) must never erase stored keys.
    expect(isAuthRejectionError(new ApiError("unauthorized", "Proxy 503", undefined, 503))).toBe(false);
    expect(isAuthRejectionError(new ApiError("forbidden", "Proxy 502", undefined, 502))).toBe(false);
    expect(isAuthRejectionError(new ApiError("unauthorized", "No status"))).toBe(false);
    expect(isAuthRejectionError(new ApiError("operation_forbidden", "Client check"))).toBe(false);
    expect(isAuthRejectionError(new ApiError("service_unavailable", "503", undefined, 503))).toBe(false);
    expect(isAuthRejectionError(new ApiError("service_unavailable", "Offline"))).toBe(false);
    expect(isAuthRejectionError(new TypeError("Failed to fetch"))).toBe(false);
  });
});
