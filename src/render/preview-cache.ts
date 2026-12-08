import { previewDisplayLeases } from './preview-display-leases.js';
import { lutimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DesignError } from '../contracts/common.js';
import { validateCanonicalDirectory } from '../project/paths.js';
import { currentPreviewMarker, previewBuildsRoot } from './preview-build-paths.js';
import { readPreviewCacheConfig, type PreviewCacheConfig } from './preview-cache-config.js';
import { readPreviewCandidate } from './preview-cache-record.js';
import { PreviewCacheAccess } from './preview-cache-access.js';
import { sweepPreviewCache, type PreviewCacheSweepPorts } from './preview-cache-sweep.js';
import { renderIdPattern } from './render-keys.js';

const recentUseLimit = 4096;

type CachePorts = Pick<PreviewCacheSweepPorts, 'isRegistered' | 'persistedPins' | 'evicted' | 'stateDir' | 'releaseIdleBuildWorkers'> & {
 recoverGenerations?: PreviewCacheSweepPorts['recoverGenerations'];
 selectCurrent?(signal: AbortSignal): PreviewCacheSweepPorts['selectCurrent'];
};
interface CurrentPreview { id: string; verifiedAt: number; write: Promise<void> }

export class PreviewCache {
 private readonly stopSignal = new AbortController();
 private readonly retiring = new Map<string, () => Promise<void>>();
 private readonly maintenance = new Set<Promise<void>>();
 private readonly users = new Map<string, number>();
 private readonly evicting = new Set<string>();
 private readonly access: PreviewCacheAccess;
 private readonly current = new Map<string, CurrentPreview>();
 private readonly pins = new Map<string, number>();
 private readonly verificationFailures = new Map<string, number>();
 private timer?: NodeJS.Timeout;
 private interval?: NodeJS.Timeout;
 private running?: Promise<void>;
 private due = Infinity;
 private nextSweepAt = 0;
 private topologyVersion = 0;

 constructor(private readonly ports: CachePorts, private readonly config: PreviewCacheConfig = readPreviewCacheConfig()) {
  this.access = new PreviewCacheAccess(ports.stateDir);
 }

 start(): void {
  if (this.interval || this.stopSignal.signal.aborted) return;
  this.schedule(0);
  this.interval = setInterval(() => this.schedule(0), this.config.intervalMs).unref();
 }

 built(): void {
  if (this.interval) this.schedule(this.config.buildDebounceMs);
 }

 topologyChanged(): void {
  this.topologyVersion++;
  this.built();
 }

 stop(): void {
  this.stopSignal.abort();
  clearTimeout(this.timer);
  clearInterval(this.interval);
 }

 async close(): Promise<void> {
  this.stop();
  await this.running;
  await Promise.all(this.maintenance);
  await this.access.close();
  previewDisplayLeases.close(this);
 }

 hold(id: string): (() => void) | undefined {
  if (!renderIdPattern.test(id) || this.evicting.has(id)) return;
  this.users.set(id, (this.users.get(id) ?? 0) + 1);
  return () => {
   const count = this.users.get(id) ?? 0;
   if (count <= 1) {
    this.users.delete(id);
    this.retireIdle(id);
   } else this.users.set(id, count - 1);
  };
 }

 afterReaders(id: string, task: () => Promise<void>): void {
  this.retiring.set(id, task);
  this.retireIdle(id);
 }

 private retireIdle(id: string): void {
  const retire = this.retiring.get(id);
  if (!retire || this.users.has(id)) return;
  this.retiring.delete(id);
  const release = this.hold(id);
  if (!release) return;
  const task = retire().catch(() => {
   console.warn('Preview cache: superseded output retained for cleanup');
  }).finally(() => {
   this.maintenance.delete(task);
   release();
   this.built();
  });
  this.maintenance.add(task);
 }

 async use<T>(id: string, operation: () => Promise<T>): Promise<T> {
  const release = this.hold(id);
  if (!release) throw new DesignError('render_not_found', 'Rendered preview is unavailable');
  try { return await operation(); }
  finally { release(); }
 }

 pinFor(id: string, ttlMs: number): void {
  if (!renderIdPattern.test(id) || !Number.isFinite(ttlMs) || ttlMs <= 0) return;
  const deadline = performance.now() + ttlMs;
  if (deadline > (this.pins.get(id) ?? 0)) this.pins.set(id, deadline);
 }

 markUsed(id: string): Promise<void> {
  return renderIdPattern.test(id) ? this.access.use(id) : Promise.resolve();
 }

 async displayLease(id: string, lease: string, renew: boolean, subject: string, credential: string): Promise<void> {
  if (!renew) { previewDisplayLeases.release(this, credential, id, lease); return; }
  previewDisplayLeases.renew(this, subject, credential, id, lease);
  await this.access.use(id);
 }

 async markCurrent(artboard: string, id: string, verifiedAt: number): Promise<void> {
  const previous = this.current.get(artboard);
  if (previous && verifiedAt < previous.verifiedAt) return;
  if (previous?.id === id) {
   previous.verifiedAt = verifiedAt;
   return previous.write.catch(() => undefined);
  }
  const release = this.hold(id);
  if (!release) return;
  const write = Promise.resolve(previous?.write).catch(() => undefined).then(() => this.writeCurrent(id, verifiedAt));
  const current = { id, verifiedAt, write };
  this.current.delete(artboard);
  this.current.set(artboard, current);
  if (this.current.size > recentUseLimit) {
   const oldest = this.current.keys().next();
   if (!oldest.done) this.current.delete(oldest.value);
  }
  try { await write; }
  catch { if (this.current.get(artboard) === current) this.current.delete(artboard); }
  finally { release(); }
 }

 private async writeCurrent(id: string, verifiedAt: number): Promise<void> {
  const root = await previewBuildsRoot(this.ports.stateDir);
  const directory = await validateCanonicalDirectory(path.join(root, id), { requireCanonical: true });
  const marker = path.join(directory, currentPreviewMarker);
  await writeFile(marker, '', { flag: 'wx' }).catch((error: unknown) => {
   if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'EEXIST') throw error;
  });
  await lutimes(marker, verifiedAt / 1000, verifiedAt / 1000);
 }

 private protected(id: string, usedAt: number): boolean {
  return this.users.has(id) || previewDisplayLeases.protects(this, id) || (this.pins.get(id) ?? 0) > performance.now() ||
   this.access.protected(id, usedAt, this.config.graceMs);
 }

 private beginEviction(id: string): (() => void) | undefined {
  if (this.users.has(id) || this.evicting.has(id)) return;
  this.evicting.add(id);
  return () => { this.evicting.delete(id); };
 }

 private schedule(delay: number): void {
  if (this.stopSignal.signal.aborted) return;
  const due = Math.max(this.nextSweepAt, performance.now() + delay);
  if (due >= this.due) return;
  this.due = due;
  this.arm();
 }

 private arm(): void {
  clearTimeout(this.timer);
  if (this.running || this.stopSignal.signal.aborted || !Number.isFinite(this.due)) return;
  this.timer = setTimeout(() => {
   this.due = Infinity;
   const started = performance.now();
   this.running = this.sweep().finally(() => {
    const now = performance.now();
    // Coalesce build and interval triggers that arrived during a long sweep.
    if (now - started >= this.config.buildDebounceMs) {
     this.nextSweepAt = now + this.config.buildDebounceMs;
     this.due = Math.max(this.due, this.nextSweepAt);
    }
    this.running = undefined;
    this.arm();
   });
  }, Math.max(0, this.due - performance.now())).unref();
 }

 private async recoverGenerations(build: string, id: string): Promise<boolean> {
  if (this.users.has(id) || !this.ports.recoverGenerations) return false;
  const release = this.hold(id);
  if (!release) return false;
  try { return await this.ports.recoverGenerations(build, id); }
  finally { release(); }
 }

 private async sweep(): Promise<void> {
  await this.access.prepare(true);
  if (!this.access.maySweep) return;
  const now = performance.now();
  for (const [id, deadline] of this.pins) if (deadline <= now) this.pins.delete(id);
  const signal = this.stopSignal.signal;
  const version = this.topologyVersion;
  const result = await sweepPreviewCache({ verificationFailures: this.verificationFailures,
   ...this.ports, config: this.config, signal, startupGrace: () => this.access.inStartupGrace(this.config.graceMs),
   selectCurrent: this.ports.selectCurrent?.(signal),
   recoverGenerations: (build, id) => this.recoverGenerations(build, id),
   recency: (id, usedAt) => this.access.recency(id, usedAt),
   current: (build, id) => readPreviewCandidate(build, id, signal),
   protected: (id, usedAt) => version !== this.topologyVersion || this.protected(id, usedAt),
   beginEviction: id => this.beginEviction(id),
   evicted: async ids => {
    for (const id of ids) this.access.forget(id);
    await this.ports.evicted(ids);
   },
  });
  if (result.removed || result.errors || result.held) {
   console.warn(`Preview cache sweep: removed=${result.removed} bytesFreed=${result.bytesFreed} errors=${result.errors}${result.held ? ` held=${result.held}` : ''}${result.quarantinedBytes ? ` quarantinedBytes=${result.quarantinedBytes}` : ''}${result.safetyRefusal ? ` safetyRefusal=${JSON.stringify(result.safetyRefusal)}` : ''}`);
  }
 }
}
