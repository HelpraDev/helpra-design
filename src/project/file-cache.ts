import type { BigIntStats } from 'node:fs';

const MAX_ENTRIES = 20_000;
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

 close(): void { this.closed = true; this.files.clear(); this.bytes = 0; }

 private delete(path: string, file: CachedFile): void {
  this.files.delete(path);
  this.bytes -= file.bytes;
 }
}
