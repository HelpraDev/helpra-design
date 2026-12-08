import type { BigIntStats } from 'node:fs';
import { createHash } from 'node:crypto';
import { opendir, realpath, stat as followStat } from 'node:fs/promises';
import path from 'node:path';
import { sameFilesystemPath } from '../project/paths.js';
import { generationPattern, outputPointer } from './preview-output-generation.js';
import { currentPreviewMarker, previewOutputStagingSuffix } from './preview-build-paths.js';
import { entryStat, identity, isLocalLinkName, sameEntry, UnsafePreviewTree, type EntryIdentity, type VerifiedDirectory } from './preview-cache-fs.js';
import type { MaintenanceBudget } from '../shared/maintenance-budget.js';
import type { PreviewLinkChanges } from './preview-link-changes.js';
import type { NativeDeletion } from './preview-delete-backend.js';

const layout = new Set(['input', 'output', 'output' + previewOutputStagingSuffix]);
const maxDepth = 64;
export const maxMeasuredEntries = 65536;
export const cacheDirectoryName = /^render-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export class QuarantinedMemberChanged extends UnsafePreviewTree {}
export class PendingQuarantineLink extends UnsafePreviewTree {}
export class UnverifiedHardLinks extends QuarantinedMemberChanged {}

function requireControlledLinks(links: PreviewLinkChanges | undefined, entry: EntryIdentity, nlink: bigint): void {
 const membership = links?.membership(entry, nlink);
 if (membership === 'pending') throw new PendingQuarantineLink('Shared preview file belongs to an unchecked slot');
 if (membership !== 'verified') throw new UnverifiedHardLinks('Preview file has unverified hard links');
}

export interface MeasuredPreview {
 bytes: number;
 unselectedGenerations?: boolean;
 usedAt: number;
 currentAt: number;
 fingerprint: string;
 stat: EntryIdentity;
}
export interface TreeMember extends EntryIdentity { directory: boolean }
export type TreeMembers = Map<string, TreeMember>;
const time = (nanoseconds: bigint): number => Number(nanoseconds) / 1e6;

export async function measurePreview(build: string, signal: AbortSignal,
 options: { layoutOnly?: boolean; anchored?: VerifiedDirectory; members?: TreeMembers; identify?: NativeDeletion['identify']; preflightShared?: NativeDeletion['identify']; links?: PreviewLinkChanges; census?: Pick<PreviewLinkChanges, 'observe'>; privateRoot?: boolean; budget?: MaintenanceBudget } = {}): Promise<MeasuredPreview | undefined> {
 const { anchored, members, identify, links, budget } = options;
 const stat = anchored ? await followStat(anchored.address, { bigint: true }) : await entryStat(build);
 if (!stat.isDirectory() || !sameFilesystemPath(await realpath(build), build)) throw new UnsafePreviewTree('Preview entry changed');
 const hash = createHash('sha256');
 let generations = 0, legacy = false, hasPointer = false;
 let bytes = 0, usedAt = time(stat.mtimeNs), currentAt = 0, entries = 0;
 const owned = (entry: BigIntStats) => process.geteuid && entry.uid === BigInt(process.geteuid()) && (options.privateRoot || !(entry.mode & 0o022n));
 const walk = async (directory: string, depth: number, parentStat: BigIntStats, controlled: boolean, parent?: VerifiedDirectory): Promise<boolean> => {
  if (depth > maxDepth) throw new UnsafePreviewTree('Preview directory exceeds the traversal limit');
  for await (const entry of await opendir(parent?.address ?? directory)) {
   await budget?.checkpoint();
   signal.throwIfAborted();
   if (++entries > maxMeasuredEntries) throw new UnsafePreviewTree('Preview directory exceeds the inventory limit');
   const marker = depth === 0 && entry.name === currentPreviewMarker;
   const pointer = depth === 0 && (entry.name === outputPointer ||
    entry.name.startsWith(outputPointer + '.') && /^\.preview-output\.[a-f0-9-]{36}\.tmp$/.test(entry.name));
   if (depth === 0 && !marker && !pointer && !layout.has(entry.name) && !generationPattern.test(entry.name)) return false;
   if (depth === 0) {
    if (generationPattern.test(entry.name)) generations++;
    if (entry.name === 'output') legacy = true;
    if (entry.name === outputPointer) hasPointer = true;
   }
   const target = path.join(directory, entry.name);
   const filename = path.join(parent?.address ?? directory, entry.name);
   const child = await entryStat(filename);
   if (child.dev !== stat.dev || child.isSymbolicLink()) throw new UnsafePreviewTree('Preview contains a link or mount');
   const member = { ...identity(child), directory: child.isDirectory() };
   if (options.census && controlled && child.isFile() && child.nlink > 1n && owned(child) &&
       parent && await isLocalLinkName(parent, entry.name, member)) {
    options.census.observe(String(parentStat.dev) + '/' + parentStat.ino, entry.name, member);
   }
   if (options.preflightShared && child.isFile() && child.nlink > 1n && parent) {
    requireControlledLinks(links, member, child.nlink);
    if (process.platform !== 'win32') {
     await options.preflightShared({ ...parent.childRequest(entry.name, member, false), controlledLinks: Number(child.nlink) }, signal);
    }
   }
   const observed = child.isFile() && links ? { ...member, changed: links.original(member) } : member;
   hash.update(JSON.stringify([depth, entry.name, observed, String(child.mode), String(child.size), String(child.mtimeNs)]));
   const windows = parent && identify && await identify(parent.childRequest(entry.name, member, member.directory), signal);
   members?.set(path.relative(build, target), { ...member, ...(windows && { windows }) });
   if (marker || pointer) {
    if (!child.isFile() || child.size > (pointer ? 64n : 0n)) throw new UnsafePreviewTree('Invalid preview marker');
    if (marker) currentAt = time(child.mtimeNs);
    else bytes += Number(child.size);
    continue;
   }
   usedAt = Math.max(usedAt, time(child.mtimeNs));
   if (child.isDirectory()) {
    if (options.layoutOnly) continue;
    const opened = parent && await parent.openChild(target, member);
    try { if (!await walk(target, depth + 1, child, controlled && !!owned(child), opened)) return false; }
    finally { await opened?.close(); }
   } else if (child.isFile() && depth > 0 && child.nlink > 0n) bytes += Number(child.size);
   else throw new UnsafePreviewTree('Preview contains an unsupported entry');
  }
  return true;
 };
 if (await walk(build, 0, stat, !!owned(stat), anchored)) return { bytes, usedAt, currentAt, fingerprint: hash.digest('hex'), stat: identity(stat),
  unselectedGenerations: generations > 0 && (!hasPointer || legacy || generations > 1) };
}

export async function removePreviewContents(directory: VerifiedDirectory, root: string, members: TreeMembers,
 signal: AbortSignal, options: { confirms?: (expected: EntryIdentity, current: EntryIdentity) => Promise<boolean>; links?: PreviewLinkChanges; budget?: MaintenanceBudget } = {}, depth = 0): Promise<number> {
 if (depth > maxDepth) throw new UnsafePreviewTree('Preview directory exceeds the traversal limit');
 await directory.verify();
 const { links, budget } = options;
 let freed = 0;
 for await (const entry of await opendir(directory.address)) {
  await budget?.checkpoint();
  signal.throwIfAborted();
  const target = path.join(directory.target, entry.name);
  const filename = path.join(directory.address, entry.name);
  const stat = await entryStat(filename);
  const initial = identity(stat);
  const expected = members.get(path.relative(root, target));
  if (!expected || !sameEntry(expected, initial) || expected.directory !== stat.isDirectory()) {
   throw new QuarantinedMemberChanged('Quarantined entry changed');
  }
  if (!expected.directory) {
   const unchanged = expected.changed === initial.changed || await options.confirms?.(expected, initial);
   if (!stat.isFile() || !unchanged) throw new QuarantinedMemberChanged('Quarantined entry changed');
   if (stat.nlink > 1n && links) requireControlledLinks(links, initial, stat.nlink);
  }
  if (stat.isDirectory()) {
   const child = await directory.openChild(target, initial);
   try { freed += await removePreviewContents(child, root, members, signal, options, depth + 1); }
   finally { await child.close(); }
  }
  await directory.removeChild(entry.name, { ...expected, changed: initial.changed }, stat.isDirectory(), signal);
  if (!stat.isDirectory()) freed += Number(stat.size);
 }
 return freed;
}
