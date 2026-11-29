import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { DesignError } from '../contracts/common.js';
import { ensureDesignWorkspace } from '../project/design-workspace.js';
import { discoverDaemon, startOrJoinDaemon, type ReadyDaemon } from './daemon.js';
import { readExportConfiguration } from './export-config.js';

type Layout = Awaited<ReturnType<typeof ensureDesignWorkspace>>;

export async function launchLocalDaemon(layout: Layout, controlPort?: number, previewPort?: number) {
  const sourceExport = readExportConfiguration(process.env);
  const options = {
    stateDir: layout.runtime, registryDir: layout.root, uiSessionsDir: layout.uiSessions,
    embedParentOrigin: process.env.DESIGN_EMBED_PARENT_ORIGIN,
    controlPort: controlPort ?? 4310, previewPort: previewPort ?? 4311,
    ...(sourceExport ? { sourceExport } : {}),
  };
  try { return await startOrJoinDaemon(layout.daemonLock, options); }
  catch (error) {
    if (layout.runtime === layout.root || controlPort !== undefined || previewPort !== undefined ||
        !(error instanceof Error && 'code' in error && error.code === 'EADDRINUSE')) throw error;
    return startOrJoinDaemon(layout.daemonLock, { ...options, controlPort: 0, previewPort: 0 });
  }
}

export function openLocalUi(origin: string): void {
  if (!process.stdout.isTTY || process.env.CI) return;
  const command = process.platform === 'win32' ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', origin] : [origin];
  const child = spawn(command, args, { stdio: 'ignore', windowsHide: true });
  child.on('error', () => { /* The ready record still provides the UI origin. */ });
  child.unref();
}

export async function ensureLocalDaemon(layout: Layout): Promise<ReadyDaemon> {
  const active = await discoverDaemon(layout.daemonLock);
  if (active) return active;
  const entry = fileURLToPath(new URL('./daemon-entry.ts', import.meta.url));
  const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  const child = spawn(process.execPath, ['--import', loader, entry, layout.root, layout.runtime], {
    stdio: 'ignore', detached: true, windowsHide: true,
  });
  let startupFailed = false;
  child.on('error', () => { startupFailed = true; });
  child.unref();
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && !startupFailed) {
    const running = await discoverDaemon(layout.daemonLock);
    if (running) return running;
    if (child.exitCode !== null || child.signalCode !== null) break;
    await delay(100);
  }
  if (child.exitCode === null && child.signalCode === null) child.kill();
  throw new DesignError('service_unavailable', 'Could not start the local Helpra Design daemon.');
}

export function closeOnSignals(close: () => Promise<void>): void {
  const shutdown = () => {
    void close().catch(() => { process.stderr.write('Helpra Design could not shut down cleanly.\n'); process.exitCode = 1; });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
