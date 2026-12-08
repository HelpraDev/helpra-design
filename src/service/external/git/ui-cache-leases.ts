import type { GitSource } from '../../../contracts/external-integrations.js';
import { gitRepoKey } from './auto-sync.js';

function uiSnapshotKey(source: GitSource, sameRepo: boolean): string {
  return JSON.stringify([gitRepoKey(source), sameRepo ? null : source.subdir]);
}

export class UiCacheLeases {
  private readonly leases = new Map<string, Map<string, number>>();

  private tail = Promise.resolve();

  run<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.tail.then(operation);
    this.tail = task.then(() => undefined, () => undefined);
    return task;
  }

  hold(source: GitSource, oid: string, sameRepo: boolean): () => Promise<void> {
    const key = uiSnapshotKey(source, sameRepo);
    const revisions = this.leases.get(key) ?? new Map<string, number>();
    revisions.set(oid, (revisions.get(oid) ?? 0) + 1);
    this.leases.set(key, revisions);
    let released = false;
    return () => this.run(async () => {
      if (released) return;
      released = true;
      const count = revisions.get(oid) ?? 1;
      if (count > 1) revisions.set(oid, count - 1);
      else revisions.delete(oid);
      if (!revisions.size) this.leases.delete(key);
    });
  }

  kept(source: GitSource, sameRepo: boolean): Iterable<string> {
    return this.leases.get(uiSnapshotKey(source, sameRepo))?.keys() ?? [];
  }
}
