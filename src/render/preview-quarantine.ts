import { MaintenanceBudget } from '../shared/maintenance-budget.js';
import { PreviewLinkChanges } from './preview-link-changes.js';
import { randomUUID } from 'node:crypto';
import { mkdir, opendir, rename } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import { isMissing, readProjectFile } from '../project/paths.js';
import { directoryStrategy, entryStat, identity, sameEntry, UnsafePreviewTree, type VerifiedDirectory, type EntryIdentity } from './preview-cache-fs.js';
import { cacheDirectoryName, PendingQuarantineLink, QuarantinedMemberChanged, UnverifiedHardLinks, maxMeasuredEntries, measurePreview, removePreviewContents, type MeasuredPreview, type TreeMembers } from './preview-cache-tree.js';
import { openPreviewDeletion, type NativeDeletion } from './preview-delete-backend.js';
import { withQuarantineEntry } from './preview-quarantine-lock.js';
import { publishPreviewState } from './preview-state-file.js';

const quarantineName = '.preview-gc';
const slotPattern = /^(render-[a-f0-9-]{36})\.[a-f0-9-]{36}$/;
const identitySchema = z.strictObject({ dev: z.string(), ino: z.string(), changed: z.string(), windows: z.string().regex(/^[a-f0-9]{48}$/).optional() });
const journalSchema = z.strictObject({
 id: z.string().regex(cacheDirectoryName), slot: z.string().regex(slotPattern), slotStat: identitySchema,
 phase: z.enum(['moving', 'confirmed']), stat: identitySchema, bytes: z.number().nonnegative().finite(),
 members: z.array(z.tuple([z.string(), identitySchema.extend({ directory: z.boolean() })])).max(maxMeasuredEntries),
});
type Journal = z.infer<typeof journalSchema>;
const holdSchema = z.strictObject({ admission: z.literal(true).optional(), bytes: z.number().int().nonnegative(), slot: z.string().regex(slotPattern).optional() });
type Hold = z.infer<typeof holdSchema>;
const absent = (error: unknown): undefined => { if (!isMissing(error)) throw error; };
const marker = (id: string) => id + '.json';
const holdMarker = (id: string) => id + '.hold';

async function verifyPrivate(directory: string) {
 const stat = await entryStat(directory);
 const uid = process.geteuid?.();
 if (!stat.isDirectory() || stat.isSymbolicLink() ||
     uid !== undefined && (stat.uid !== BigInt(uid) || (stat.mode & 0o7777n) !== 0o700n)) {
  throw new UnsafePreviewTree('Preview quarantine must be owned by the service user with mode 0700');
 }
 return identity(stat);
}

export class PreviewQuarantine {
 private constructor(private readonly root: VerifiedDirectory, private readonly privateDir: VerifiedDirectory, private readonly backend: NativeDeletion, private readonly links: PreviewLinkChanges, private readonly budget: MaintenanceBudget) {}

 static async exists(root: string): Promise<boolean> {
  return !!await entryStat(path.join(root, quarantineName)).catch(absent);
 }

 static async open(root: string, signal = new AbortController().signal, budget = new MaintenanceBudget(signal),
  links = new PreviewLinkChanges(), expectedRoot?: EntryIdentity): Promise<PreviewQuarantine> {
  let native: NativeDeletion | undefined;
  const openDirectory = directoryStrategy(process.platform, undefined, (request, abort) => {
   if (!native) throw new UnsafePreviewTree('Preview native worker is not ready');
   return native.remove({ ...request, controlledLinks: links.count(request.expected) }, abort);
  });
  let cache: VerifiedDirectory | undefined, privateDir: VerifiedDirectory | undefined;
  try {
   const runtime = await openDirectory(path.dirname(root));
   try { cache = await openDirectory(root, runtime, expectedRoot); } finally { await runtime.close(); }
   const location = path.join(cache.address, quarantineName);
   await mkdir(location, { mode: 0o700 }).catch((error: unknown) => {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')) throw error;
   });
   privateDir = await cache.openChild(path.join(root, quarantineName), await verifyPrivate(location));
   native = await openPreviewDeletion(signal, cache.childRequest(quarantineName, privateDir.stat, true), (entry, changed) => links.record(entry, changed));
   return new PreviewQuarantine(cache, privateDir, native, links, budget);
  } catch (error) { links.close(); await native?.close(); await privateDir?.close(); await cache?.close(); throw error; }
 }

 async dispose(): Promise<void> {
  try { await this.backend.close(); }
  finally { this.links.close(); await this.privateDir.close(); await this.root.close(); }
 }

 private async hold(id: string, value: Hold): Promise<void> {
  await this.privateDir.verify();
  await publishPreviewState(path.join(this.privateDir.address, holdMarker(id)), JSON.stringify(value));
  if (value.slot && !value.admission) await this.backend.progress({ action: 'forget', id });
 }

 private async held(name: string, legacy: () => Promise<Hold>): Promise<Hold | undefined> {
  const markerPath = holdMarker(name);
  const value = await readProjectFile(this.privateDir.target, markerPath, { requireCanonicalRoot: true, maxBytes: 256 },
   bytes => bytes.toString('utf8')).catch((error: unknown) => {
    if (error instanceof DesignError && error.code === 'resource_limit') return '';
    return absent(error);
   });
  if (value === undefined) return;
  try {
   const parsed = holdSchema.safeParse(JSON.parse(value));
   if (parsed.success && (!parsed.data.slot || parsed.data.slot.startsWith(name + '.'))) return parsed.data;
  } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  // Preserve a damaged or legacy hold and reconstruct its accounting.
  const record = await legacy();
  await this.privateDir.verify();
  await publishPreviewState(path.join(this.privateDir.address, markerPath), JSON.stringify(record));
  return record;
 }

 private async journalHold(id: string, signal: AbortSignal): Promise<Hold | undefined> {
  const record = await this.held(id, async () => {
   const journal = await this.journal(id);
   if (!journal) return { bytes: 0 };
   return { bytes: await this.retainedBytes(journal, signal) ?? journal.bytes, slot: journal.slot };
  });
  if (!record) return;
  if (record.slot) {
   const stat = await entryStat(path.join(this.privateDir.address, record.slot)).catch(absent);
   if (stat?.isDirectory()) {
    // Accounting only needs an anchored lookup. A held slot can have lost its
    // private mode; its contents must never enter the authorized deletion census.
    const slot = await this.privateDir.openChild(path.join(this.privateDir.target, record.slot), identity(stat))
     .catch((error: unknown) => { if (!(error instanceof UnsafePreviewTree || error instanceof Error && 'code' in error && error.code === 'EACCES')) throw error; });
    if (!slot) return record;
    try {
     if ((await entryStat(path.join(slot.address, id)).catch(absent))?.isDirectory()) return record;
    } finally { await slot.close(); }
   }
  }
  // Missing slots contribute no bytes. A hold without a recoverable journal
  // stays fail-closed; any extant slot is accounted for by the orphan scan.
  if (!record.slot) return { bytes: 0, slot: undefined };
  const name = holdMarker(id);
  const stat = await entryStat(path.join(this.privateDir.address, name));
  await this.privateDir.removeChild(name, identity(stat), false);
 }

 private async journal(id: string): Promise<Journal | undefined> {
  try {
   return await readProjectFile(this.privateDir.target, marker(id), { requireCanonicalRoot: true, maxBytes: 32 * 1024 ** 2 },
    bytes => {
     const parsed = journalSchema.safeParse(JSON.parse(bytes.toString('utf8')));
     return parsed.success && parsed.data.id === id && parsed.data.slot.startsWith(id + '.') ? parsed.data : undefined;
    });
  } catch (error) { if (error instanceof SyntaxError || isMissing(error)) return; throw error; }
 }

 private verifyNamespace(signal: AbortSignal) {
  return this.backend.verifyPrivate(this.root.childRequest(quarantineName, this.privateDir.stat, true), signal);
 }

 private async openSlot(name: string, signal: AbortSignal, expected?: Journal['slotStat']) {
  await this.verifyNamespace(signal);
  const stat = await verifyPrivate(path.join(this.privateDir.address, name));
  if (expected && !sameEntry(expected, stat)) throw new UnsafePreviewTree('Quarantine slot identity changed');
  const slot = await this.privateDir.openChild(path.join(this.privateDir.target, name), stat);
  try {
   const windows = await this.backend.verifyPrivate(this.privateDir.childRequest(name, expected ?? stat, true), signal);
   return { ...slot, stat: { ...slot.stat, ...(windows && { windows }) } };
  } catch (error) { await slot.close(); throw error; }
 }

 private async removeSlot(slot: VerifiedDirectory, expected: Journal['slotStat'], signal: AbortSignal) {
  await slot.verify();
  const name = path.basename(slot.target);
  await this.backend.verifyPrivate(this.privateDir.childRequest(name, expected, true), signal);
  await this.privateDir.removeChild(name, expected, true, signal);
 }

 private async remove(directory: VerifiedDirectory, slot: VerifiedDirectory, journal: Journal, signal: AbortSignal): Promise<number> {
  await this.verifyNamespace(signal);
  await this.backend.verifyPrivate(this.privateDir.childRequest(journal.slot, journal.slotStat, true), signal);
  const freed = await removePreviewContents(directory, directory.target, new Map(journal.members), signal, {
   links: this.links, budget: this.budget,
   confirms: async (expected, current) =>
    await this.backend.progress({ action: 'confirm', slot: journal.slot, expected, current }, signal) === 'confirmed',
  });
  await directory.verify();
  await slot.verify();
  await slot.removeChild(journal.id, journal.stat, true, signal);
  await this.removeSlot(slot, journal.slotStat, signal);
  return freed;
 }

 private async removeJournal(id: string, signal: AbortSignal): Promise<void> {
  const name = marker(id);
  const stat = await entryStat(path.join(this.privateDir.address, name)).catch(absent);
  if (stat) {
   await this.backend.progress({ action: 'forget', id }, signal);
   await this.privateDir.removeChild(name, identity(stat), false, signal).catch(absent);
  }
 }

 private retained(journal: Journal) {
  return entryStat(path.join(this.privateDir.address, journal.slot, journal.id)).catch(absent);
 }

 async completed(ids: readonly string[], signal = new AbortController().signal): Promise<void> {
  for (const id of ids) {
   if (!cacheDirectoryName.test(id) || signal.aborted) continue;
   await withQuarantineEntry(this.root.target, id, async () => {
    const journal = await this.journal(id);
    if (journal && !await this.retained(journal)) await this.removeJournal(id, signal);
   });
  }
 }

 private async retainedBytes(journal: Journal, signal: AbortSignal) {
  const tree = path.join(this.privateDir.target, journal.slot, journal.id);
  return (await measurePreview(tree, signal, { budget: this.budget }).catch(() => undefined))?.bytes;
 }

 async remaining(id: string, signal: AbortSignal): Promise<number | undefined> {
  const journal = await this.journal(id).catch(() => undefined);
  if (journal) return this.retainedBytes(journal, signal);
 }

 private async admitSlot(journal: Journal, signal: AbortSignal) {
  const slot = await this.openSlot(journal.slot, signal, journal.slotStat);
  try {
   const tree = path.join(slot.target, journal.id);
   if (!await entryStat(path.join(slot.address, journal.id)).catch(absent)) return;
   const anchored = await slot.openChild(tree, journal.stat);
   try {
    const measured = await measurePreview(tree, signal, { anchored, census: this.links.slotCensus(journal.slot), privateRoot: true, budget: this.budget });
    if (!measured) throw new UnsafePreviewTree('Unrecognized quarantine layout');
   } finally { await anchored.close(); }
  } finally { await slot.close(); }
  await this.links.watch(journal.slot, journal.members, this.backend, this.budget, signal, true);
 }

 private async inventorySlots(signal: AbortSignal, onError: (error: unknown) => void) {
  const unpublished = new Map<string, Hold>();
  // Count all remaining quarantine names before the first unlink, including
  // members of other interrupted slots that share this inode.
  for await (const entry of await opendir(this.privateDir.address)) {
   await this.budget.checkpoint();
   const id = entry.name.slice(0, -5);
   if (!entry.name.endsWith('.json') || !cacheDirectoryName.test(id)) continue;
   const held = await this.journalHold(id, signal).catch(error => { onError(error); return { bytes: 0, admission: false }; });
   if (held && !held.admission) continue;
   const journal = await this.journal(id).catch(error => { onError(error); return undefined; });
   if (!journal) continue;
   try {
    if (!await entryStat(path.join(this.privateDir.address, journal.slot)).catch(absent)) continue;
    await this.links.inventorySlot(async () => {
     await this.admitSlot(journal, signal);
     if (held) {
      const name = holdMarker(id);
      await this.privateDir.removeChild(name, identity(await entryStat(path.join(this.privateDir.address, name))), false, signal);
     }
    });
   } catch (error) {
    if (signal.aborted) throw error;
    await this.links.excludeMembers(journal.members, this.budget);
    if (!held) {
     onError(error);
     const refusal = { slot: journal.slot, bytes: journal.bytes, admission: true as const };
     try { await this.hold(id, refusal); }
     catch (failure) { onError(failure); unpublished.set(id, refusal); }
    }
   }
  }
  return unpublished;
 }

 async drain(signal: AbortSignal, invalidate: (id: string) => void | Promise<void>, onError: (error: unknown) => void, completeInventory = true) {
  await this.verifyNamespace(signal);
  const unpublished = await this.inventorySlots(signal, onError);
  const usage = { bytes: 0, count: 0, removed: 0, freed: 0, held: 0 };
  for await (const entry of await opendir(this.privateDir.address)) {
   if (signal.aborted) break;
   await this.budget.checkpoint();
   if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
   const id = entry.name.slice(0, -5);
   if (!cacheDirectoryName.test(id)) continue;
   await withQuarantineEntry(this.root.target, id, async () => {
    let approved: Journal | undefined, before: number | undefined;
    try {
     const held = unpublished.get(id) ?? await this.journalHold(id, signal);
     if (held !== undefined) {
      if (!held.slot) return;
      this.links.excludeSlot(held.slot);
      usage.held++;
      usage.count++;
      usage.bytes += held.bytes;
      return;
     }
     approved = await this.journal(id);
     if (!approved) {
      // An incomplete old journal does not approve any tree. The orphan scan holds extant trees.
      await this.removeJournal(id, signal);
      return;
     }
     const retained = await this.retained(approved);
     if (!retained) {
      if (approved.phase === 'confirmed' && !await entryStat(path.join(this.root.address, id)).catch(absent)) await invalidate(id);
      await this.removeJournal(id, signal);
      return;
     }
     before = await this.retainedBytes(approved, signal) ?? approved.bytes;
     const slot = await this.openSlot(approved.slot, signal, approved.slotStat);
     try {
      const directory = await slot.openChild(path.join(slot.target, id), approved.stat);
      try {
       await this.backend.identify(slot.childRequest(id, approved.stat, true), signal);
       if (!await entryStat(path.join(this.root.address, id)).catch(absent)) await invalidate(id);
       usage.freed += await this.remove(directory, slot, approved, signal);
       usage.removed++;
      } finally { await directory.close(); }
     } finally { await slot.close(); }
     await this.removeJournal(id, signal);
    } catch (error) {
     if (signal.aborted) return;
     const deferredLinks = error instanceof PendingQuarantineLink || error instanceof UnverifiedHardLinks && !completeInventory;
     if (!deferredLinks && !isMissing(error)) onError(error);
     if (!approved || !await this.retained(approved)) return;
     // A stale pre-upgrade journal cannot prove who changed its inode. Keep the
     // evidence and stop traversing that slot on every scheduled sweep.
     const remaining = await this.retainedBytes(approved, signal);
     if (!deferredLinks && error instanceof QuarantinedMemberChanged) {
      // The slot stays ineligible this sweep even if its marker cannot be saved.
      this.links.excludeSlot(approved.slot);
      await this.hold(id, { bytes: remaining ?? approved.bytes, slot: approved.slot }).catch(onError);
      usage.held++;
     }
     usage.bytes += remaining ?? approved.bytes;
     usage.freed += Math.max(0, (before ?? 0) - (remaining ?? before ?? 0));
     usage.count++;
    }
   });
  }
  for await (const entry of await opendir(this.privateDir.address)) {
   if (signal.aborted) break;
   await this.budget.checkpoint();
   const slot = slotPattern.exec(entry.name);
   const id = slot?.[1] ?? entry.name;
   if (!cacheDirectoryName.test(id)) continue;
   await withQuarantineEntry(this.root.target, id, async () => {
    try {
     if (slot) {
      const held = await this.journalHold(id, signal);
      if (!held && (await this.journal(id))?.slot === entry.name) return;
      // This slot may still have names in the census from before it lost its journal.
      this.links.excludeSlot(entry.name);
      if (held?.slot === entry.name) {
       if (!await entryStat(path.join(this.privateDir.address, marker(id))).catch(absent)) {
        usage.count++; usage.held++; usage.bytes += held.bytes;
       }
       return;
      }
     }
     const location = path.join(this.privateDir.target, entry.name);
     if (slot && !await entryStat(path.join(location, id)).catch(absent)) {
      const opened = await this.openSlot(entry.name, signal);
      try { await this.removeSlot(opened, opened.stat, signal); }
      finally { await opened.close(); }
      return;
     }
     // Unknown and legacy contents are held without recursive deletion.
     usage.count++;
     const measure = async () => (await measurePreview(slot ? path.join(location, id) : location, signal, { budget: this.budget }))?.bytes ?? 0;
     const held = await this.held(entry.name, async () => ({ bytes: await measure() }));
     usage.held++;
     if (held !== undefined) { usage.bytes += held.bytes; return; }
     const bytes = await measure();
     await this.hold(entry.name, { bytes });
     usage.bytes += bytes;
     onError(new UnsafePreviewTree('Unapproved quarantine tree retained'));
    } catch (error) {
     if (slot) this.links.excludeSlot(entry.name);
     if (!isMissing(error) && !signal.aborted) onError(error);
    }
   });
  }
  return usage;
 }

 async evict(id: string, expected: MeasuredPreview, signal: AbortSignal, claim: () => (() => void) | undefined,
  onQuarantined: () => void): Promise<boolean> {
  if (!cacheDirectoryName.test(id)) return false;
  try { return await withQuarantineEntry(this.root.target, id, () => this.moveAndRemove(id, expected, signal, claim, onQuarantined)); }
  catch (error) { if (error instanceof PendingQuarantineLink) return false; throw error; }
 }

 private async moveAndRemove(id: string, expected: MeasuredPreview, signal: AbortSignal,
  claim: () => (() => void) | undefined, onQuarantined: () => void): Promise<boolean> {
  const source = path.join(this.root.address, id);
  const target = path.join(this.root.target, id);
  const held = await this.root.openChild(target, expected.stat);
  const members: TreeMembers = new Map();
  try {
   const measured = await measurePreview(target, signal, { anchored: held, members,
    preflightShared: this.backend.identify, identify: process.platform === 'win32' ? this.backend.identify : undefined, links: this.links, budget: this.budget });
   if (!measured || measured.stat.changed !== expected.stat.changed || measured.fingerprint !== expected.fingerprint) {
    throw new UnsafePreviewTree('Preview changed after inventory');
   }
   const windows = await this.backend.identify(this.root.childRequest(id, measured.stat, true), signal);
   await this.privateDir.verify();
   await this.verifyNamespace(signal);
   if (await entryStat(path.join(this.privateDir.address, marker(id))).catch(absent)) return false;
   signal.throwIfAborted();
   const release = claim();
   if (!release) return false;
   try {
    const name = id + '.' + randomUUID();
    await mkdir(path.join(this.privateDir.address, name), { mode: 0o700 });
    const slot = await this.openSlot(name, signal);
    try {
     const journal: Journal = {
      id, slot: name, slotStat: slot.stat,
      phase: 'moving', stat: { ...measured.stat, ...(windows && { windows }) }, bytes: measured.bytes, members: [...members],
     };
     return await this.moveIntoSlot(source, held, slot, journal, signal, onQuarantined);
    } finally { await slot.close(); }
   } finally { release(); }
  } finally { await held.close(); }
 }

 private async moveIntoSlot(source: string, held: VerifiedDirectory, slot: VerifiedDirectory, journal: Journal,
  signal: AbortSignal, onQuarantined: () => void): Promise<boolean> {
  const journalPath = path.join(this.privateDir.address, marker(journal.id));
  await publishPreviewState(journalPath, JSON.stringify(journal));
  signal.throwIfAborted();
  await held.verify();
  const latest = identity(await entryStat(source));
  if (!sameEntry(latest, journal.stat) || latest.changed !== journal.stat.changed) throw new UnsafePreviewTree('Preview changed before quarantine');
  await slot.verify();
  await this.verifyNamespace(signal);
  await this.backend.verifyPrivate(this.privateDir.childRequest(journal.slot, journal.slotStat, true), signal);
  await rename(source, path.join(slot.address, journal.id));
  let moved: VerifiedDirectory | undefined;
  try {
   try {
    moved = await slot.openChild(path.join(slot.target, journal.id), journal.stat);
    await this.backend.identify(slot.childRequest(journal.id, journal.stat, true), signal);
   } catch (error) {
    if (!signal.aborted) {
     // These names were counted while live, before this slot existed.
     await this.links.excludeMembers(journal.members, this.budget, true);
     await this.hold(journal.id, { bytes: journal.bytes, slot: journal.slot }).catch(() => undefined);
    }
    throw error;
   }
   onQuarantined();
   await publishPreviewState(journalPath, JSON.stringify({ ...journal, phase: 'confirmed' }));
   await this.links.watch(journal.slot, journal.members, this.backend, this.budget, signal);
   await this.remove(moved, slot, journal, signal);
   return true;
  } catch (error) {
   // This slot can now outlive subsequent evictions. Enroll its single-name
   // groups too, before another build can unlink a shared alias.
   if (!signal.aborted) {
    try { await this.links.watch(journal.slot, journal.members, this.backend, this.budget, signal, true); }
    catch { await this.links.excludeMembers(journal.members, this.budget, true); }
   }
   throw error;
  } finally { await moved?.close(); }
 }
}
