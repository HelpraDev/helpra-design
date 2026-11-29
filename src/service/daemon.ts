import { randomBytes, randomUUID } from 'node:crypto';
import { lstat, readFile, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import packageMetadata from '../../package.json' with { type: 'json' };
import { DesignError } from '../contracts/common.js';
import { validateOrigins } from '../contracts/origins.js';
import { isMissing, jsonText, replaceFile } from '../project/paths.js';
import { tryAcquireFileLease } from '../project/file-lease.js';
import { createService, type ServiceOptions } from './index.js';
import { requestLoopback } from './loopback-http.js';

const ownerSchema = z.object({
  schemaVersion: z.literal(1),
  pid: z.number().int().positive(),
  processStartTime: z.iso.datetime(),
  version: z.string(),
  ipcToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
const readySchema = ownerSchema.extend({ controlOrigin: z.string(), previewOrigin: z.string() });
export type ReadyDaemon = z.infer<typeof readySchema>;

const startupTimeoutMs = 15_000;

async function readLock(filename: string): Promise<ReadyDaemon | undefined> {
  try {
    const metadata = await lstat(filename);
    if (!metadata.isFile() || metadata.size === 0 || metadata.size > 4096) return undefined;
    const raw = await readFile(filename, 'utf8');
    try {
      const parsed = readySchema.strict().safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : undefined;
    } catch (error) {
      if (error instanceof SyntaxError) return undefined;
      throw error;
    }
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

async function verify(lock: ReadyDaemon): Promise<boolean> {
  const request = { signal: AbortSignal.timeout(1000) };
  try {
    validateOrigins(lock, 'local');
    const health = await requestLoopback(`${lock.controlOrigin}/api/health`, request);
    const metadata = z.object({ service: z.literal('helpra-design'), version: z.literal(lock.version),
      controlOrigin: z.literal(lock.controlOrigin), previewOrigin: z.literal(lock.previewOrigin) });
    if (!health.ok || !metadata.safeParse(await health.json()).success) return false;
    const identity = await requestLoopback(`${lock.controlOrigin}/api/identity`, {
      ...request, headers: { Authorization: `Bearer ${lock.ipcToken}` },
    });
    return identity.ok && z.object({
      ok: z.literal(true), data: z.object({ actor: z.literal('agent'), mode: z.literal('local') }),
    }).safeParse(await identity.json()).success;
  } catch { return false; }
}

export async function discoverDaemon(filename: string): Promise<ReadyDaemon | undefined> {
  const stored = await readLock(filename);
  if (!stored || !await verify(stored)) return undefined;
  if (stored.version !== packageMetadata.version) throw new DesignError('service_unavailable', 'The running Helpra Design daemon uses a different version.');
  return stored;
}

async function publish(filename: string, lock: ReadyDaemon): Promise<void> {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  await writeFile(temporary, jsonText(lock), { flag: 'wx', mode: 0o600 });
  try { await replaceFile(temporary, filename); }
  finally { await rm(temporary, { force: true }); }
}

async function startDaemon(filename: string, options: ServiceOptions, release: () => void) {
  let service: Awaited<ReturnType<typeof createService>> | undefined;
  try {
    // A previous version may still own a healthy listener without a file lease.
    const running = await discoverDaemon(filename);
    if (running) {
      release();
      return { descriptor: running };
    }
    const ipcToken = randomBytes(32).toString('base64url');
    const started = await createService({ ...options, agentToken: ipcToken });
    service = started;
    const descriptor: ReadyDaemon = {
      schemaVersion: 1, pid: process.pid,
      processStartTime: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      version: packageMetadata.version, ipcToken,
      controlOrigin: started.controlOrigin, previewOrigin: started.previewOrigin,
    };
    await publish(filename, descriptor);
    let stopped: Promise<void> | undefined;
    const close = () => stopped ??= started.close().then(async () => {
      if ((await readLock(filename))?.ipcToken === ipcToken) await rm(filename, { force: true });
    }).finally(release);
    return { descriptor, owned: { ...started, close } };
  } catch (error) {
    try { await service?.close(); }
    finally { release(); }
    throw error;
  }
}

export async function startOrJoinDaemon(filename: string, options: ServiceOptions, timeoutMs = startupTimeoutMs): Promise<{
  descriptor: ReadyDaemon;
  owned?: Awaited<ReturnType<typeof createService>>;
}> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const release = await tryAcquireFileLease(`${filename}.lease`);
    if (release) return startDaemon(filename, options, release);

    // An active lease prevents a second writer even while the listener is starting or draining.
    const running = await discoverDaemon(filename);
    if (running) return { descriptor: running };
    const remaining = deadline - performance.now();
    if (remaining > 0) await delay(Math.min(75, remaining));
  }
  throw new DesignError('service_unavailable', 'The Helpra Design daemon did not become ready.');
}
