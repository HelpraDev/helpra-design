import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { DesignError } from '../../contracts/design-error.js';
import { tryAcquireFileLease } from '../../project/file-lease.js';
import { atomicProjectWrite, readProjectBytes } from '../../project/paths.js';

const file = 'local-ide-bridge.json';
const marker = z.strictObject({ origin: z.url(), expires: z.number().nonnegative() });

export async function localBridgeActive(directory: string, origin: string) {
  try {
    const value = marker.parse(JSON.parse((await readProjectBytes(directory, file, true)).toString()));
    return value.origin === origin && value.expires > Date.now();
  } catch { return false; }
}

export async function runLocalBridge(directory: string, origin: string, signal: AbortSignal): Promise<void> {
  const release = await tryAcquireFileLease(path.join(directory, 'local-ide-bridge.lease'));
  if (!release) throw new DesignError('service_unavailable', 'The local IDE bridge is already running.');
  try {
    process.stderr.write(`Local IDE discovery enabled for ${origin}. Open the editor in Orca or use a T3 Code project in the same working copy.\n`);
    while (!signal.aborted) {
      await atomicProjectWrite(directory, file, JSON.stringify({ origin, expires: Date.now() + 12_000 }), true);
      await delay(4000, undefined, { signal }).catch(() => undefined);
    }
  } finally {
    try { await atomicProjectWrite(directory, file, JSON.stringify({ origin, expires: 0 }), true); }
    finally { release(); }
  }
}
