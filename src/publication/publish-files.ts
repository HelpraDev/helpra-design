import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { DesignError } from '../contracts/common.js';

export function isMissing(error: unknown): boolean {
 return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

/** Stable, bounded snapshots; never follow a link or wait for a FIFO writer. */
export async function readIpcJson(filename: string, maximum: number): Promise<{ value: unknown; text: string; observedAt: string } | undefined> {
 let handle;
 try {
  handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const before = await handle.stat();
  if (!before.isFile() || before.nlink !== 1 || before.size > maximum) throw new DesignError('service_unavailable', 'Publication storage is unavailable');
  const bytes = Buffer.alloc(maximum + 1), { bytesRead } = await handle.read(bytes, 0, bytes.length, 0), after = await handle.stat();
  if (bytesRead !== before.size || bytesRead > maximum || after.nlink !== 1 || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new DesignError('service_unavailable', 'Publication storage changed during read');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead));
  return { value: JSON.parse(text) as unknown, text, observedAt: new Date(before.mtimeMs).toISOString() };
 } catch (error) { if (isMissing(error)) return undefined; throw error; }
 finally { await handle?.close(); }
}

/** Canonical IPC objects contain validated ASCII fields; duplicate JSON keys cannot match. */
export function canonicalIpcJson(value: unknown): string {
 return JSON.stringify(value, (_key: string, item: unknown): unknown => item !== null && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) : item) + '\n';
}

export async function assertIpcDirectory(directory: string): Promise<void> {
 const info = await lstat(directory);
 if (!path.isAbsolute(directory) || !info.isDirectory() || directory !== await realpath(directory)) throw new DesignError('service_unavailable', 'Publication storage is unavailable');
}

export async function syncIpcDirectory(directory: string): Promise<void> {
 const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
 try { await handle.sync(); } finally { await handle.close(); }
}
