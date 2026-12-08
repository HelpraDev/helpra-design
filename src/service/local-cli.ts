import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { DesignError } from '../contracts/common.js';
import { ensureDesignWorkspace } from '../project/design-workspace.js';
import { discoverDaemon, startOrJoinDaemon, type ReadyDaemon } from './daemon.js';
import { readExportConfiguration } from './export-config.js';
import { readUpdateMode } from './application-update.js';
import { activeApplicationVersion, startupUpdates } from './installed-application.js';

type Layout = Awaited<ReturnType<typeof ensureDesignWorkspace>>;

export async function launchLocalDaemon(layout: Layout, controlPort?: number, previewPort?: number, updateMode = readUpdateMode()) {
  const sourceExport = readExportConfiguration(process.env);
  const embedParentOrigin = process.env.DESIGN_EMBED_PARENT_ORIGIN;
  let instance: Awaited<ReturnType<typeof startOrJoinDaemon>> | undefined;
  let closing = false;
  const updates = startupUpdates(layout.state, updateMode, embedParentOrigin ? undefined : () => {
    if (closing || !instance?.owned) throw new DesignError('update_unavailable', 'The local service is closing.');
    const { close, controlOrigin, previewOrigin } = instance.owned;
    return { close, launch: { entry: 'daemon', args: [layout.root, layout.runtime, new URL(controlOrigin).port, new URL(previewOrigin).port, updateMode] } };
  });
  const options = {
    stateDir: layout.runtime, registryDir: layout.root, uiSessionsDir: layout.uiSessions,
    embedParentOrigin, updates,
    controlPort: controlPort ?? 4310, previewPort: previewPort ?? 4311,
    ...(sourceExport ? { sourceExport } : {}),
  };
  try { instance = await startOrJoinDaemon(layout.daemonLock, options); }
  catch (error) {
    if (layout.runtime === layout.root || controlPort !== undefined || previewPort !== undefined ||
        !(error instanceof Error && 'code' in error && error.code === 'EADDRINUSE')) throw error;
    instance = await startOrJoinDaemon(layout.daemonLock, { ...options, controlPort: 0, previewPort: 0 });
  }
  if (!instance.owned) return instance;
  const { owned } = instance;
  return { ...instance, owned: { ...owned, close: () => { closing = true; return owned.close(); } } };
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
  const expected = await activeApplicationVersion(layout.state, readUpdateMode());
  const active = await discoverDaemon(layout.daemonLock, expected);
  if (active) return active;
  const source = import.meta.url.endsWith('.ts');
  const entry = fileURLToPath(new URL(source ? './daemon-entry.ts' : './daemon-entry.js', import.meta.url));
  const loader = source ? ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href] : [];
  const child = spawn(process.execPath, [...loader, entry, layout.root, layout.runtime], {
    stdio: 'ignore', detached: true, windowsHide: true,
  });
  let startupFailed = false;
  child.on('error', () => { startupFailed = true; });
  child.unref();
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && !startupFailed) {
    const running = await discoverDaemon(layout.daemonLock, expected);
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
