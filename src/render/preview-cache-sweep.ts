import { PreviewLinkChanges } from './preview-link-changes.js';
import { MaintenanceBudget } from '../shared/maintenance-budget.js';
import { opendir } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../project/paths.js';
import type { RenderRecord } from '../contracts/render.js';
import type { PreviewCacheConfig } from './preview-cache-config.js';
import { previewBuildsRoot } from './preview-build-paths.js';
import { PreviewInventory } from './preview-cache-inventory.js';
import type { CurrentCandidate, TopologyDecision } from './preview-cache-record.js';
import { cacheDirectoryName, measurePreview } from './preview-cache-tree.js';
import { PreviewDeletionUnavailable, previewCandidateVerifier } from './preview-delete-backend.js';
import { directoryStrategy, entryStat, identity, UnsafePreviewTree, type VerifiedDirectory } from './preview-cache-fs.js';
import { PreviewQuarantine } from './preview-quarantine.js';

const scanConcurrency = 4;
const indexBatchSize = 64;

export interface PreviewCacheSweepPorts {
 stateDir: string;
 config: PreviewCacheConfig;
 signal: AbortSignal;
 verificationFailures?: Map<string, number>;
 releaseIdleBuildWorkers?(): void;
 startupGrace?(): boolean;
 isRegistered(workingCopyId: string, projectId: string): boolean;
 persistedPins?(): Promise<ReadonlySet<string>>;
 current(build: string, id: string): Promise<CurrentCandidate | undefined>;
 selectCurrent?(record: RenderRecord): Promise<TopologyDecision>;
 recoverGenerations?(build: string, id: string): Promise<boolean>;
 recency?(id: string, usedAt: number): number;
 protected(id: string, usedAt: number): boolean;
 beginEviction(id: string): (() => void) | undefined;
 evicted(ids: readonly string[]): void | Promise<void>;
}

export interface PreviewCacheSweepResult {
 removed: number;
 bytesFreed: number;
 errors: number;
 quarantinedBytes?: number;
 safetyRefusal?: string;
 held?: number;
}

async function inventory(root: string, store: PreviewInventory, ports: PreviewCacheSweepPorts,
 result: PreviewCacheSweepResult, budget: MaintenanceBudget, census: PreviewLinkChanges, cache: VerifiedDirectory) {
 let bytes = 0, count = 0, skipped = false, overQuota = false;
 const cacheStat = await entryStat(root);
 const serviceOwned = process.geteuid && cacheStat.uid === BigInt(process.geteuid()) && !(cacheStat.mode & 0o022n);
 const privateRoot = !!serviceOwned && (cacheStat.mode & 0o077n) === 0n;
 const dir = await opendir(cache.address);
 let finished = false;
 try {
  while (!ports.signal.aborted && !finished) {
   await budget.checkpoint();
   const batch: Promise<void>[] = [];
   try {
    for (let index = 0; index < scanConcurrency; index++) {
     const entry = await dir.read();
     if (!entry) { finished = true; break; }
     const id = entry.name;
     if (!entry.isDirectory() || !cacheDirectoryName.test(id)) continue;
     const build = path.join(root, id);
     batch.push((async () => {
      const inGrace = ports.startupGrace?.() ?? false;
      if (inGrace) {
       skipped = true;
       if (!ports.recoverGenerations) return;
      }
      const scan = async () => {
       if (!serviceOwned || inGrace) return measurePreview(build, ports.signal, { budget, layoutOnly: inGrace });
       const anchored = await cache.openChild(build, await entryStat(path.join(cache.address, id)).then(identity));
       try { return await measurePreview(build, ports.signal, { budget, census, privateRoot, anchored }); }
       finally { await anchored.close(); }
      };
      let measured = await scan();
      if (measured?.unselectedGenerations && await ports.recoverGenerations?.(build, id) && !inGrace) measured = await scan();
      if (inGrace || !measured) return;
      const current = await ports.current(build, id);
      const selection = current ? await selectionOf(current.record, ports) : undefined;
      const canRemove = selection !== 'unknown' && !ports.protected(id, measured.usedAt);
      bytes += measured.bytes;
      count++;
      if (!overQuota && (count > ports.config.maxBuilds || bytes > ports.config.maxBytes)) {
       overQuota = true;
       ports.releaseIdleBuildWorkers?.();
      }
      store.add({ ...measured, id, recency: ports.recency?.(id, measured.usedAt) ?? measured.usedAt, selection,
       ...(current && { currentKey: current.key, createdAt: current.createdAt, digest: current.digest }),
      }, canRemove);
     })().catch((error: unknown) => { if (!ports.signal.aborted && !isMissing(error)) result.errors++; }));
    }
   } finally { await Promise.all(batch); }
  }
 } finally { await dir.close(); }
 return { bytes, count, skipped };
}

async function selectionOf(record: RenderRecord, ports: PreviewCacheSweepPorts): Promise<TopologyDecision> {
 if (!ports.isRegistered(record.workingCopyId, record.projectId)) return 'removed';
 return ports.selectCurrent ? ports.selectCurrent(record) : 'preferred';
}

async function evictOldest(ports: PreviewCacheSweepPorts, store: PreviewInventory, quarantine: PreviewQuarantine,
 pins: ReadonlySet<string> | undefined, usage: { bytes: number; count: number }, cutoff: { id: string; recency: number } | undefined,
 result: PreviewCacheSweepResult, budget: MaintenanceBudget): Promise<void> {
 const evicted: string[] = [];
 const finish = async () => {
  if (!evicted.length) return;
  const ids = evicted.splice(0);
  await ports.evicted(ids);
  await quarantine.completed(ids, ports.signal);
 };
 try {
  for await (const entry of store.byAge()) {
   if (ports.signal.aborted) break;
   await budget.checkpoint();
   if (pins?.has(entry.id) || ports.protected(entry.id, entry.usedAt)) continue;
   const recent = cutoff && (entry.recency > cutoff.recency || entry.recency === cutoff.recency && entry.id >= cutoff.id);
   if (recent && usage.bytes <= ports.config.maxBytes && usage.count <= ports.config.maxBuilds) break;
   let retired = false, removed = false;
   try {
    removed = await quarantine.evict(entry.id, entry, ports.signal, () => ports.protected(entry.id, entry.usedAt)
     ? undefined : ports.beginEviction(entry.id), () => { retired = true; });
   } catch (error) {
    if (!ports.signal.aborted && !isMissing(error)) result.errors++;
    if (error instanceof PreviewDeletionUnavailable || error instanceof UnsafePreviewTree) result.safetyRefusal = error.message;
   }
   if (!retired) continue;
   const remaining = removed ? 0 : await quarantine.remaining(entry.id, ports.signal) ?? entry.bytes;
   const freed = Math.max(0, entry.bytes - remaining);
   usage.bytes -= freed;
   result.bytesFreed += freed;
   if (removed) { result.removed++; usage.count--; }
   else result.quarantinedBytes = (result.quarantinedBytes ?? 0) + remaining;
   evicted.push(entry.id);
   if (evicted.length >= indexBatchSize) await finish();
  }
 } finally { await finish(); }
}

export async function sweepPreviewCache(ports: PreviewCacheSweepPorts): Promise<PreviewCacheSweepResult> {
 const result: PreviewCacheSweepResult = { removed: 0, bytesFreed: 0, errors: 0 };
 let quarantine: PreviewQuarantine | undefined;
 let store: PreviewInventory | undefined;
 const links = new PreviewLinkChanges();
 try {
  const budget = new MaintenanceBudget(ports.signal);
  const root = await previewBuildsRoot(ports.stateDir);
  store = new PreviewInventory();
  const cache = await directoryStrategy()(root);
  const usage = await inventory(root, store, ports, result, budget, links, cache).finally(() => cache.close());
  // A partial inventory cannot prove the default or recency order of the skipped builds.
  const recoverOnly = usage.skipped || ports.startupGrace?.();
  if (recoverOnly && !await PreviewQuarantine.exists(root)) return result;
  if (ports.signal.aborted) return result;
  const pins = await ports.persistedPins?.();
  quarantine = await PreviewQuarantine.open(root, ports.signal, budget, links, cache.stat);
  const drained = await quarantine.drain(ports.signal, id => ports.evicted([id]), error => {
   result.errors++;
   if (error instanceof PreviewDeletionUnavailable || error instanceof UnsafePreviewTree) result.safetyRefusal = error.message;
  }, !recoverOnly && result.errors === 0);
  usage.bytes += drained.bytes;
  usage.count += drained.count;
  result.bytesFreed += drained.freed;
  result.removed += drained.removed;
  if (drained.held) result.held = drained.held;
  if (drained.bytes) result.quarantinedBytes = drained.bytes;
  if (!recoverOnly) {
   const verifier = previewCandidateVerifier(root, ports.signal);
   const failures = ports.verificationFailures ?? new Map<string, number>();
   try {
    await store.verifyDefaults(async (id, digest) => {
     if ((failures.get(digest) ?? 0) > performance.now()) throw new Error('Preview verification deferred');
     try { return await verifier.verify(id); }
     catch (error) {
      if (!ports.signal.aborted) {
       failures.set(digest, performance.now() + 15 * 60_000);
       const oldest = failures.keys().next();
       if (failures.size > 256 && !oldest.done) failures.delete(oldest.value);
      }
      throw error;
     }
    }, () => budget.checkpoint(), () => { if (!ports.signal.aborted) result.errors++; });
   } finally { await verifier.close(); }
   let recent: { id: string; recency: number } | undefined;
   let retained = 0;
   if (ports.config.keepRecent) {
    for await (const entry of store.byAge('DESC')) {
     if (ports.signal.aborted || retained >= ports.config.keepRecent) break;
     if (!pins?.has(entry.id)) { recent = entry; retained++; }
    }
   }
   await evictOldest(ports, store, quarantine, pins, usage, recent, result, budget);
  }
 } catch (error) {
  if (!ports.signal.aborted && !isMissing(error)) {
   result.errors++;
   if (error instanceof UnsafePreviewTree || error instanceof PreviewDeletionUnavailable) result.safetyRefusal = error.message;
  }
 } finally {
  store?.close();
  await quarantine?.dispose().catch(() => { result.errors++; });
  links.close();
 }
 return result;
}
