import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { releaseVersionSchema } from '../contracts/application-update.js';
import { applicationTrialEnvironment, applicationReadySchema } from './application-update.js';
import { activeApplicationFile, applicationLaunchArgs, installedApplicationEntry } from './installed-application.js';
import { ensurePrivateDirectory, writePrivateFile } from './external/private-storage.js';
import { snapshotUpdateDatabase } from './external/update-database.js';

const startupTimeoutMs = 30_000;
const stopTimeoutMs = 5_000;

function exitCode(child: ChildProcess): Promise<number> {
  return new Promise(resolve => {
    child.once('exit', code => resolve(code ?? 1));
    child.once('error', () => resolve(1));
  });
}

async function confirmStartup(child: ChildProcess, version: string, exited: Promise<number>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => complete(false), startupTimeoutMs);
    function complete(ready: boolean) {
      child.off('message', readyMessage);
      clearTimeout(timer);
      if (ready) resolve(); else reject(new Error('The replacement service did not become ready.'));
    }
    function readyMessage(value: unknown) {
      const message = applicationReadySchema.safeParse(value);
      if (message.success && message.data.version === version) complete(true);
    }
    child.on('message', readyMessage);
    void exited.then(() => complete(false));
  });
}

async function stopTrial(child: ChildProcess, exited: Promise<number>): Promise<void> {
  const controller = new AbortController();
  child.kill('SIGTERM');
  try {
    const stopped = await Promise.race([exited.then(() => true), delay(stopTimeoutMs, false, { signal: controller.signal })]);
    if (!stopped) { child.kill('SIGKILL'); await exited; }
  } finally { controller.abort(); }
}

async function removeSnapshot(snapshot: Awaited<ReturnType<typeof snapshotUpdateDatabase>>): Promise<void> {
  await snapshot?.remove().catch(() => process.stderr.write('helpra_design_update_snapshot_cleanup_failed\n'));
}

async function main(): Promise<void> {
  const [, , directory, target, entry, ...args] = process.argv;
  const version = releaseVersionSchema.parse(target);
  if (!directory || !path.isAbsolute(directory) || (entry !== 'cli' && entry !== 'daemon')) throw new Error('Invalid application handoff.');
  await ensurePrivateDirectory(directory);
  const launch = { entry, args } as const;
  let stopping = false;
  let child: ChildProcess | undefined;
  const terminate = () => { stopping = true; child?.kill('SIGTERM'); };
  const interrupt = () => { stopping = true; child?.kill('SIGINT'); };
  process.once('SIGTERM', terminate);
  process.once('SIGINT', interrupt);
  try {
    let snapshot: Awaited<ReturnType<typeof snapshotUpdateDatabase>>;
    let trialExit: Promise<number>;
    try {
      const candidate = await installedApplicationEntry(path.join(directory, version), version, launch);
      if (stopping) return;
      snapshot = await snapshotUpdateDatabase(directory);
      if (stopping) { await removeSnapshot(snapshot); return; }
      child = spawn(process.execPath, [candidate, ...args], {
        stdio: ['inherit', 'inherit', 'inherit', 'ipc'], windowsHide: true,
        env: { ...process.env, [applicationTrialEnvironment]: '1' },
      });
      trialExit = exitCode(child);
      try {
        await confirmStartup(child, version, trialExit);
        if (stopping) throw new Error('The application update was interrupted.');
        await writePrivateFile(path.join(directory, activeApplicationFile), version);
      } catch (error) { await stopTrial(child, trialExit); throw error; }
    } catch {
      await snapshot?.restore();
      await removeSnapshot(snapshot);
      if (stopping) return;
      process.stderr.write('helpra_design_update_reverted\n');
      // Restore the previous database before starting a release that cannot read the new schema.
      child = spawn(process.execPath, applicationLaunchArgs(launch), { stdio: 'inherit', windowsHide: true });
      process.exitCode = await exitCode(child);
      return;
    }
    await removeSnapshot(snapshot);
    process.exitCode = await trialExit;
  } finally {
    process.off('SIGTERM', terminate);
    process.off('SIGINT', interrupt);
  }
}

await main().catch(() => { process.stderr.write('helpra_design_update_start_failed\n'); process.exitCode = 1; });
