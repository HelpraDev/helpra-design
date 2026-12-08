import { AsyncLocalStorage } from 'node:async_hooks';

interface Scope { entries: Map<string, Set<string>>; closed: boolean }
const scopes = new AsyncLocalStorage<Scope>();
const active = new Map<string, Set<Scope>>();

/** Protect readers in this process for the whole operation, including between paged member reads. */
export async function withSnapshotReadScope<T>(read: () => Promise<T>): Promise<T> {
  if (scopes.getStore()?.closed === false) return read();
  const scope: Scope = { entries: new Map(), closed: false };
  try { return await scopes.run(scope, read); }
  finally {
    scope.closed = true;
    for (const root of scope.entries.keys()) {
      const readers = active.get(root);
      readers?.delete(scope);
      if (!readers?.size) active.delete(root);
    }
  }
}

export function protectSnapshotInScope(root: string, revision: string): void {
  const scope = scopes.getStore();
  if (!scope || scope.closed) return;
  let revisions = scope.entries.get(root);
  if (!revisions) {
    revisions = new Set();
    scope.entries.set(root, revisions);
    const readers = active.get(root) ?? new Set();
    readers.add(scope);
    active.set(root, readers);
  }
  revisions.add(revision);
}

export function snapshotIsInUse(root: string, revision: string): boolean {
  for (const scope of active.get(root) ?? []) if (scope.entries.get(root)?.has(revision)) return true;
  return false;
}
