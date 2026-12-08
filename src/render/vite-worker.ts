import '../service/application-slot-lease.js';
import { readdirSync, readFileSync } from 'node:fs';
import { DesignError } from '../contracts/common.js';
import { viteWorkerMessageSchema, viteWorkerResponseSchema, type ViteWorkerResponse } from './vite-protocol.js';

const buildsRoot = process.argv[2];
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

function onMessage(message: unknown): void {
  const parsed = viteWorkerMessageSchema.safeParse(message);
  if (!parsed.success || !buildsRoot) {
    beginShutdown();
    return;
  }
  const request = parsed.data;
  if ('type' in request) {
    beginShutdown();
    return;
  }
  if (shuttingDown || activeBuilds) {
    beginShutdown();
    return;
  }
  activeBuilds++;
  void (async () => {
    const reply = (response: ViteWorkerResponse) => {
      if (process.connected) process.send?.(viteWorkerResponseSchema.parse(response));
    };
    try {
      const { executeStagedViteBuild } = await import('./vite-build.js');
      await executeStagedViteBuild(buildsRoot, request.params);
      reply({ protocol: 1, id: request.id, ok: true, rssBytes: process.memoryUsage().rss });
    } catch (error) {
      reply({
        protocol: 1, id: request.id, ok: false, rssBytes: process.memoryUsage().rss,
        code: error instanceof DesignError ? error.code : 'build_failed',
        message: error instanceof DesignError ? error.message : 'Controlled preview build failed. Check the entrypoint and supported imports.',
      });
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
