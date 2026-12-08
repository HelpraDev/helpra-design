import { readdirSync, readFileSync } from 'node:fs';
import { DesignError } from '../contracts/common.js';
import { executeViteBuild, type ViteBuildParams } from './vite-build.js';

export interface ViteWorkerRequest {
  readonly id: number;
  readonly params: ViteBuildParams;
}

export interface ViteWorkerShutdown {
  readonly type: 'shutdown';
}

export type ViteWorkerMessage = ViteWorkerRequest | ViteWorkerShutdown;

export type ViteWorkerResponse =
  | { readonly id: number; readonly ok: true; readonly rssBytes?: number }
  | { readonly id: number; readonly ok: false; readonly code?: string; readonly message: string; readonly rssBytes?: number };

let activeBuilds = 0;
let shuttingDown = false;
let finishingShutdown = false;
let failsafeTimer: NodeJS.Timeout | undefined;

function directChildPids(): number[] {
  if (process.platform !== 'linux') return [];
  const pids = new Set<number>();
  try {
    for (const tid of readdirSync('/proc/self/task')) {
      try {
        const text = readFileSync(`/proc/self/task/${tid}/children`, 'utf8').trim();
        if (!text) continue;
        for (const token of text.split(/\s+/)) {
          const pid = Number(token);
          if (Number.isSafeInteger(pid) && pid > 0) pids.add(pid);
        }
      } catch { /* Task may have exited while scanning. */ }
    }
  } catch { /* /proc unavailable. */ }
  return [...pids];
}

async function stopAndReapDirectChildren(): Promise<void> {
  let children = directChildPids();
  if (!children.length) return;
  for (const pid of children) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* Already exited. */ }
  }
  const start = Date.now();
  let escalated = false;
  while (Date.now() - start < 450) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    children = directChildPids();
    if (!children.length) return;
    if (!escalated && Date.now() - start >= 200) {
      escalated = true;
      for (const pid of children) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* Already exited. */ }
      }
    }
  }
}

function finishShutdownIfIdle(): void {
  if (!shuttingDown || activeBuilds > 0 || finishingShutdown) return;
  finishingShutdown = true;
  process.removeListener('message', onMessage);
  if (process.connected) {
    try { process.disconnect?.(); } catch { /* Channel may already be closing. */ }
  }
  // Stop and await reaping of any loader child services (e.g. tsx/esbuild) before this worker
  // exits so no <defunct> zombies are reparented to PID 1 or a subreaper.
  if (!failsafeTimer) {
    failsafeTimer = setTimeout(() => process.exit(0), 1_000);
    failsafeTimer.unref();
  }
  void stopAndReapDirectChildren().finally(() => {
    clearTimeout(failsafeTimer);
    process.exit(0);
  });
}

function beginShutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  finishShutdownIfIdle();
}

function onMessage(message: ViteWorkerMessage): void {
  if ('type' in message) {
    if (message.type === 'shutdown') beginShutdown();
    return;
  }
  if (shuttingDown) return;
  const request: ViteWorkerRequest = message;
  activeBuilds++;
  void (async () => {
    try {
      await executeViteBuild(request.params);
      const reply: ViteWorkerResponse = { id: request.id, ok: true, rssBytes: process.memoryUsage().rss };
      if (process.connected) process.send?.(reply);
    } catch (error) {
      const reply: ViteWorkerResponse =
        error instanceof DesignError
          ? { id: request.id, ok: false, code: error.code, message: error.message, rssBytes: process.memoryUsage().rss }
          : {
              id: request.id,
              ok: false,
              message: error instanceof Error ? error.message : 'Controlled preview build failed.',
              rssBytes: process.memoryUsage().rss,
            };
      if (process.connected) process.send?.(reply);
    } finally {
      activeBuilds--;
      finishShutdownIfIdle();
    }
  })();
}

process.on('disconnect', beginShutdown);
process.on('SIGTERM', beginShutdown);
process.on('SIGINT', beginShutdown);
process.on('message', onMessage);
