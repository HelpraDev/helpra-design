import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { z } from "zod";
import { ApiError, isAuthRejectionError } from "../ApiError.js";
import { ExternalAuthError } from "./api.js";

type Snapshot<T> = { data?: T; failure?: { error: unknown }; pending?: boolean; blocked?: boolean; refreshedAt?: number };
type Reader<T> = (signal: AbortSignal, previous: unknown) => Promise<T>;
type RefreshOutcome = "updated" | "failed" | "cancelled";
type Request = { controller: AbortController; task: Promise<RefreshOutcome>; reconcile?: (data: unknown) => unknown };
const cacheLimit = 160;

function authorized(error: unknown): boolean {
  return !isAuthRejectionError(error) && (!(error instanceof ExternalAuthError || error instanceof ApiError) ||
    !['unauthorized', 'forbidden', 'missing_reference', 'operation_forbidden'].includes(error.code));
}

function readSnapshot<T>(snapshot: Snapshot<unknown> | undefined, schema: z.ZodType<T>): Snapshot<T> {
  if (snapshot?.data === undefined) return { failure: snapshot?.failure, pending: snapshot?.pending, blocked: snapshot?.blocked };
  const data = schema.safeParse(snapshot.data);
  return data.success ? { data: data.data, pending: snapshot.pending, blocked: snapshot.blocked } : { failure: { error: data.error } };
}

export class SessionResources {
  private snapshots = new Map<string, Snapshot<unknown>>();
  private requests = new Map<string, Request>();
  private listeners = new Map<string, Set<() => void>>();

  get(key: string | undefined): Snapshot<unknown> | undefined {
    return key ? this.snapshots.get(key) : undefined;
  }

  subscribe(key: string | undefined, listener: () => void, cancelWhenUnused = false): () => void {
    if (!key) return () => {};
    const listeners = this.listeners.get(key) ?? new Set();
    listeners.add(listener);
    this.listeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        this.listeners.delete(key);
        if (cancelWhenUnused) queueMicrotask(() => {
          if (!this.listeners.has(key)) this.cancelRead(key);
        });
      }
    };
  }

  private write(key: string, snapshot: Snapshot<unknown>): void {
    this.snapshots.delete(key);
    this.snapshots.set(key, snapshot);
    for (const listener of this.listeners.get(key) ?? []) listener();
    if (this.snapshots.size <= cacheLimit) return;
    for (const [candidate, value] of this.snapshots) {
      if (candidate !== key && !value.pending && !this.listeners.has(candidate)) {
        this.snapshots.delete(candidate);
        break;
      }
    }
  }

  private cancelRead(key: string): void {
    this.requests.get(key)?.controller.abort();
    this.requests.delete(key);
  }

  forget(key: string): void {
    this.cancelRead(key);
    if (this.snapshots.delete(key)) for (const listener of this.listeners.get(key) ?? []) listener();
  }

  refresh<T>(key: string, read: Reader<T>, invalidate = false, { blockPrevious = false, keepRefreshedAt = false } = {}): Promise<RefreshOutcome> {
    if (this.get(key)?.pending) return Promise.resolve("cancelled");
    if (invalidate) this.cancelRead(key);
    const running = this.requests.get(key);
    if (running) return running.task;
    const controller = new AbortController();
    const { signal } = controller;
    const request: Request = { controller, task: Promise.resolve().then(() => {
      signal.throwIfAborted();
      return read(signal, this.get(key)?.data);
    }).then((data): RefreshOutcome => {
      if (signal.aborted) return "cancelled";
      this.write(key, {
        data: request.reconcile ? request.reconcile(data) : data,
        refreshedAt: keepRefreshedAt ? this.get(key)?.refreshedAt : Date.now(),
      });
      return "updated";
    }, (error: unknown): RefreshOutcome => {
      if (signal.aborted) return "cancelled";
      this.write(key, authorized(error) ? { data: this.get(key)?.data, failure: { error } } : { failure: { error } });
      return "failed";
    }).finally(() => {
      if (!signal.aborted) this.requests.delete(key);
    }) };
    this.requests.set(key, request);
    if (blockPrevious) this.write(key, { ...this.get(key), blocked: true, failure: undefined });
    return request.task;
  }

  update<T>(key: string, schema: z.ZodType<T>, change: (current: T | undefined) => T | undefined, mergeRead = false): void {
    const previous = this.get(key);
    if (previous?.pending) return;
    const current = readSnapshot(previous, schema).data;
    const data = change(current);
    if (data === undefined && current === undefined) return;
    if (mergeRead) {
      const request = this.requests.get(key);
      if (request) {
        const earlier = request.reconcile;
        request.reconcile = result => change(readSnapshot({ data: earlier ? earlier(result) : result }, schema).data);
      }
    } else {
      this.cancelRead(key);
    }
    this.write(key, { data, blocked: previous?.blocked, failure: previous?.failure,
      refreshedAt: previous?.blocked || mergeRead ? previous?.refreshedAt : Date.now() });
  }

  async mutate<T, R>(key: string, schema: z.ZodType<T>, change: (current: T | undefined) => T | undefined,
    save: () => Promise<R>, reconcile: (optimistic: T | undefined, result: R) => T | undefined): Promise<R> {
    const previous = this.get(key);
    if (previous?.pending) throw new ExternalAuthError("account_conflict");
    const data = change(readSnapshot(previous, schema).data);
    const pending = { data, pending: true };
    this.cancelRead(key);
    this.write(key, pending);
    try {
      const result = await save();
      if (this.get(key) === pending) this.write(key, { data: reconcile(data, result) });
      return result;
    } catch (error) {
      if (this.get(key) === pending) this.write(key, authorized(error) ? previous ?? {} : { failure: { error } });
      throw error;
    }
  }

  clear(): void {
    for (const { controller } of this.requests.values()) controller.abort();
    this.requests.clear();
    this.snapshots.clear();
  }
}

export const ResourceCacheContext = createContext<SessionResources | undefined>(undefined);

export function useResourceCache(): SessionResources {
  const shared = useContext(ResourceCacheContext);
  const [local] = useState(() => shared ? undefined : new SessionResources());
  // Each hook normally reads the external session's cache. Standalone editor surfaces own their data.
  const cache = shared ?? local;
  if (!cache) throw new Error("Resource scope changed during render");
  useEffect(() => () => local?.clear(), [local]);
  return cache;
}

export function useCachedResource<T>(key: string | undefined, schema: z.ZodType<T>, read: Reader<T>,
  revision: number | string = 0, pollMs?: number, maxAgeMs = 0, active = true, cancelWhenUnused = false) {
  const cache = useResourceCache();
  const subscribe = useCallback((listener: () => void) => cache.subscribe(key, listener, cancelWhenUnused), [cache, key, cancelWhenUnused]);
  const get = useCallback(() => cache.get(key), [cache, key]);
  const snapshot = useSyncExternalStore(subscribe, get, () => undefined);
  const state = useMemo(() => readSnapshot(snapshot, schema), [snapshot, schema]);
  const refresh = useCallback(async (invalidate = false) => {
    if (key) await cache.refresh(key, read, invalidate);
  }, [cache, key, read]);
  const last = useRef({ key, revision });
  useEffect(() => {
    if (!key || !active) return;
    const invalidate = last.current.key === key && last.current.revision !== revision;
    last.current = { key, revision };
    const age = Date.now() - (cache.get(key)?.refreshedAt ?? 0);
    if (invalidate || age >= maxAgeMs) void refresh(invalidate);
    if (!pollMs) return;
    const timer = setInterval(() => { if (!document.hidden) void refresh(); }, pollMs);
    return () => clearInterval(timer);
  }, [cache, key, refresh, revision, pollMs, maxAgeMs, active]);

  const update = useCallback((change: (current: T | undefined) => T | undefined, mergeRead?: boolean) => {
    if (key) cache.update(key, schema, change, mergeRead);
  }, [cache, key, schema]);
  const mutate = <R,>(change: (current: T | undefined) => T | undefined, save: () => Promise<R>,
    reconcile: (optimistic: T | undefined, result: R) => T | undefined = data => data) =>
    key ? cache.mutate(key, schema, change, save, reconcile) : save();
  return { ...state, loading: Boolean(key && !snapshot), lastFailure: snapshot?.failure, refresh, update, mutate };
}
