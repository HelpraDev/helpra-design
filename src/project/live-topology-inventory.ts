import { DesignError } from '../contracts/common.js';
import type { RegistryEntry, RevisionRecord } from '../contracts/project.js';
import { localDependencyCandidates } from './module-resolution.js';

const inventoryLifetimeMs = 15 * 60_000;
const revisionsPerWorkingCopy = 8;
const maximumWorkingCopies = 64;

export function liveTopologyConflict(path: string): DesignError {
  return new DesignError('source_conflict', 'Project source changed while reading topology', { retryable: true, path });
}

export function rethrowTopologyRead(error: unknown, known?: ReadonlySet<string>): never {
  if (known && error instanceof DesignError && error.code === 'missing_reference' && error.details && typeof error.details === 'object') {
    const { details } = error;
    const missing = 'dependency' in details && typeof details.dependency === 'string'
      ? localDependencyCandidates(details.dependency).find(candidate => known.has(candidate))
      : 'path' in details && typeof details.path === 'string' && known.has(details.path) ? details.path : undefined;
    if (missing) throw liveTopologyConflict(missing);
  }
  throw error;
}

interface RevisionInventory {
  files: ReadonlySet<string>;
  expiresAt: number;
}

interface WorkingCopyInventory {
  rootPath: string;
  revisions: Map<string, RevisionInventory>;
}

/** Retain the inventory across watcher invalidation, while the browser can still be paging it. */
export class LiveTopologyInventory {
  private readonly workingCopies = new Map<string, WorkingCopyInventory>();
  private nextSweep = 0;

  constructor(private readonly isRegistered: (entry: RegistryEntry) => boolean) {}

  members(entry: RegistryEntry, revision?: string): ReadonlySet<string> | undefined {
    const now = Date.now();
    this.pruneExpired(now);
    const scope = this.workingCopies.get(entry.workingCopyId);
    if (scope?.rootPath !== entry.rootPath) return undefined;
    const inventory = revision ? scope.revisions.get(revision) : [...scope.revisions.values()].at(-1);
    return inventory && inventory.expiresAt > now ? inventory.files : undefined;
  }

  remember(entry: RegistryEntry, record: RevisionRecord): void {
    if (!this.isRegistered(entry)) return;
    const now = Date.now();
    this.pruneExpired(now);
    const { workingCopyId, rootPath } = entry;
    const scope = this.workingCopies.get(workingCopyId);
    const recent = scope?.rootPath === rootPath ? scope.revisions : new Map<string, RevisionInventory>();
    const revision = record.contentRevision;
    const files = recent.get(revision)?.files ?? new Set(record.files.map(file => file.path));
    recent.delete(revision);
    recent.set(revision, { files, expiresAt: now + inventoryLifetimeMs });
    const oldest = recent.keys().next().value;
    if (recent.size > revisionsPerWorkingCopy && oldest !== undefined) recent.delete(oldest);
    this.workingCopies.delete(workingCopyId);
    this.workingCopies.set(workingCopyId, { rootPath, revisions: recent });
    if (this.workingCopies.size > maximumWorkingCopies) {
      this.pruneExpired(now, true);
      const oldestCopy = this.workingCopies.keys().next().value;
      if (this.workingCopies.size > maximumWorkingCopies && oldestCopy !== undefined) this.forget(oldestCopy);
    }
  }

  forget(workingCopyId: string): void {
    this.workingCopies.delete(workingCopyId);
  }

  private pruneExpired(now: number, force = false): void {
    if (!force && now < this.nextSweep) return;
    this.nextSweep = now + 60_000;
    for (const [workingCopyId, { revisions }] of this.workingCopies) {
      for (const [revision, { expiresAt }] of revisions) {
        if (expiresAt <= now) revisions.delete(revision);
      }
      if (!revisions.size) this.forget(workingCopyId);
    }
  }
}
