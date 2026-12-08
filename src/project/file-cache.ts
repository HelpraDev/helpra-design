import type { BigIntStats } from 'node:fs';

const MAX_ENTRIES = 20_000;
const MAX_PARSED_ENTRIES = 2_048;
const MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const MAX_BYTES = 48 * 1024 * 1024;
const RACY_NS = 200_000_000n;

function fingerprint(stat: BigIntStats): string {
 return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

interface CachedFile {
 fingerprint: string;
 values: Map<object | string, unknown>;
 bytes: number;
}

/** Workspace-owned metadata only. Access and inode checks precede every cache lookup. */
export class FileCache {
 private readonly files = new Map<string, CachedFile>();
 private readonly parsed = new Map<string, unknown>();
 private bytes = 0;
 private closed = false;

 read<T>(path: string, stat: BigIntStats, key: object | string): { value: T } | undefined {
  const file = this.files.get(path);
  if (!file) return;
  if (file.fingerprint !== fingerprint(stat)) {
   this.delete(path, file);
   return;
  }
  this.files.delete(path);
  this.files.set(path, file);
  if (file.values.has(key)) return { value: structuredClone(file.values.get(key)) as T };
 }

 write<T>(path: string, before: BigIntStats, after: BigIntStats, key: object | string, value: T, weight = Number(before.size)): void {
  const now = BigInt(Date.now()) * 1_000_000n;
  if (this.closed || now - before.ctimeNs <= RACY_NS || now - before.mtimeNs <= RACY_NS ||
      weight > MAX_ENTRY_BYTES || fingerprint(before) !== fingerprint(after)) return;
  const identity = fingerprint(before);
  const existing = this.files.get(path);
  const values = existing?.fingerprint === identity ? existing.values : new Map<object | string, unknown>();
  if (values.has(key)) return;
  const bytes = (values.size ? existing?.bytes ?? 0 : 0) + weight + 128;
  if (existing) this.delete(path, existing);
  values.set(key, structuredClone(value));
  this.files.set(path, { fingerprint: identity, values, bytes });
  this.bytes += bytes;
  for (const [oldest, file] of this.files) {
   if (this.files.size <= MAX_ENTRIES && this.bytes <= MAX_BYTES) break;
   this.delete(oldest, file);
  }
 }

 /** Content-addressed parsed cache: caller MUST verify disk stat + content hash first. */
 readParsed<T>(key: string): { value: T } | undefined {
  if (!this.parsed.has(key)) return;
  const value = this.parsed.get(key);
  this.parsed.delete(key);
  this.parsed.set(key, value);
  return { value: structuredClone(value) as T };
 }

 writeParsed<T>(key: string, value: T): void {
  if (this.closed) return;
  this.parsed.delete(key);
  this.parsed.set(key, structuredClone(value));
  if (this.parsed.size > MAX_PARSED_ENTRIES) {
   const oldest = this.parsed.keys().next();
   if (!oldest.done) this.parsed.delete(oldest.value);
  }
 }

 close(): void { this.closed = true; this.files.clear(); this.parsed.clear(); this.bytes = 0; }

 private delete(path: string, file: CachedFile): void {
  this.files.delete(path);
  this.bytes -= file.bytes;
 }
}

const workspaceFileCaches = new WeakMap<object, FileCache>();
export function attachWorkspaceFileCache(workspace: object, cache: FileCache): void { workspaceFileCaches.set(workspace, cache); }
export function workspaceFileCache(workspace: object): FileCache | undefined { return workspaceFileCaches.get(workspace); }
