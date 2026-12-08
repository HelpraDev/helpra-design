import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { VerifiedDirectory } from '../render/preview-cache-fs.js';
import { applicationReadySchema, applicationRecoveryEnvironment, applicationTrialEnvironment,
  applicationTrialReserved, applicationTrialStart } from './application-update.js';
import { retireFailedInstall, serviceIsVacant } from './application-update-owners.js';
import { openHandoffState, openHandoffStorage, reportUpdateStorageCleanupFailure, sameInstall, updateHandoffSchema,
  type UpdateHandoff, type UpdateStorage } from './application-update-storage.js';
import { snapshotUpdateDatabase } from './external/update-database.js';
import { applicationLaunchArgs, applicationTrialArgs, installedApplicationEntry, type ApplicationLaunch } from './installed-application.js';

const startupTimeoutMs = 30_000;
const stopTimeoutMs = 5_000;
type Snapshot = Awaited<ReturnType<typeof snapshotUpdateDatabase>>;

function exitCode(child: ChildProcess): Promise<number> {
  return new Promise(resolve => {
    child.once('exit', code => resolve(code ?? 1));
    child.on('error', () => {
      if (child.pid === undefined) resolve(1);
    });
  });
}

async function confirmStartup(child: ChildProcess, version: string, exited: Promise<number>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(failed, startupTimeoutMs);
    let granted = false;
    function complete() {
      child.off('message', readyMessage);
      child.off('error', failed);
      clearTimeout(timer);
    }
    function failed() {
      complete();
      reject(new Error('The replacement service did not become ready.'));
    }
    function readyMessage(value: unknown) {
      if (value === applicationTrialReserved && !granted) {
        granted = true;
        child.send(applicationTrialStart, error => { if (error) failed(); });
        return;
      }
      const message = applicationReadySchema.safeParse(value);
      if (granted && message.success && message.data.version === version) { complete(); resolve(); }
    }
    child.on('message', readyMessage);
    child.on('error', failed);
    void exited.then(failed);
  });
}

async function exitedWithin(exited: Promise<number>): Promise<boolean> {
  const controller = new AbortController();
  try {
    return await Promise.race([exited.then(() => true), delay(stopTimeoutMs, false, { signal: controller.signal })]);
  } finally { controller.abort(); }
}

async function stopTrial(child: ChildProcess, exited: Promise<number>): Promise<void> {
  child.kill('SIGTERM');
  if (await exitedWithin(exited)) return;
  child.kill('SIGKILL');
  if (!await exitedWithin(exited)) throw new Error('The trial process did not exit.');
}

async function acquireInstallLease(storage: UpdateStorage, stopping: () => boolean): Promise<(() => void) | undefined> {
  const deadline = performance.now() + startupTimeoutMs;
  do {
    if (stopping()) return;
    const release = await storage.installLease();
    if (release) return release;
    await delay(75);
  } while (performance.now() < deadline);
}

async function removeSnapshot(snapshot: Snapshot): Promise<void> {
  await snapshot?.remove().catch(() => process.stderr.write('helpra_design_update_snapshot_cleanup_failed\n'));
}

type SupervisorOutcome = { kind: 'previous'; followSelection: boolean } | { kind: 'selected'; exited: Promise<number> };
const storageUnavailable = 'helpra_design_update_storage_unavailable';
const handoffUnverified = 'helpra_design_update_handoff_unverified';

function previous(diagnostic: string, followSelection = false): SupervisorOutcome {
  process.stderr.write(diagnostic + '\n');
  return { kind: 'previous', followSelection };
}

async function handoffIsCurrent(storage: UpdateStorage, { install, selected }: UpdateHandoff): Promise<boolean> {
  return await storage.selected() === selected && selected !== install.version &&
    sameInstall(await storage.readInstall(install.version), install);
}

async function runTrial(storage: UpdateStorage, { install, selected }: UpdateHandoff, snapshot: Snapshot,
  start: () => ChildProcess, stopping: () => boolean): Promise<SupervisorOutcome | undefined> {
  let trial: { child: ChildProcess; exited: Promise<number> } | undefined;
  let selecting = false;
  try {
    const child = start();
    trial = { child, exited: exitCode(child) };
    await confirmStartup(child, install.version, trial.exited);
    if (stopping()) throw new Error('The application update was interrupted.');
    selecting = true;
    await storage.select(install, selected);
  } catch {
    if (trial) {
      await stopTrial(trial.child, trial.exited);
      await snapshot?.restore();
    }
    await removeSnapshot(snapshot);
    if (stopping()) return;
    if (selecting) return previous('helpra_design_update_selection_failed');
    await retireFailedInstall(storage, install).catch(() => process.stderr.write('helpra_design_update_cache_cleanup_failed\n'));
    return previous('helpra_design_update_reverted');
  }
  await removeSnapshot(snapshot);
  return { kind: 'selected', exited: trial.exited };
}

async function supervise(state: VerifiedDirectory, handoff: UpdateHandoff, launch: ApplicationLaunch,
  start: (argv: string[]) => ChildProcess, stopping: () => boolean): Promise<SupervisorOutcome | undefined> {
  const storage = await openHandoffStorage(handoff).catch(() => undefined);
  if (!storage) return previous(storageUnavailable);
  let release: (() => void) | undefined;
  try {
    release = await acquireInstallLease(storage, stopping).catch(() => undefined);
    if (!release) return previous('helpra_design_update_install_lease_unavailable');
    const { install, location } = handoff;
    let snapshot: Snapshot;
    let argv: string[] | undefined;
    try {
      if (stopping() || !await serviceIsVacant(state, launch)) return;
      const current = await handoffIsCurrent(storage, handoff).catch(() => undefined);
      if (!current) return previous(handoffUnverified, current === false);

      const directory = path.join(location.directory, install.version);
      const candidate = await installedApplicationEntry(directory, install.version, launch);
      snapshot = await snapshotUpdateDatabase(state);
      if (stopping() || (snapshot && !await serviceIsVacant(state, launch))) return;
      const stillCurrent = await handoffIsCurrent(storage, handoff).catch(() => undefined);
      if (!stillCurrent) return previous(handoffUnverified, stillCurrent === false);
      argv = [...applicationTrialArgs(directory), candidate, ...launch.args];
    } catch {
      return previous(storageUnavailable);
    } finally {
      if (!argv) await removeSnapshot(snapshot);
    }
    const trialArgs = argv;
    return await runTrial(storage, handoff, snapshot, () => start(trialArgs), stopping);
  } finally {
    try { release?.(); } catch { reportUpdateStorageCleanupFailure(); }
    await storage.close().catch(reportUpdateStorageCleanupFailure);
  }
}

async function main(): Promise<void> {
  const [, , raw, entry, ...args] = process.argv;
  if (!raw || (entry !== 'cli' && entry !== 'daemon')) throw new Error('Invalid application handoff.');
  const handoff = updateHandoffSchema.parse(JSON.parse(raw) as unknown);
  const launch: ApplicationLaunch = { entry, args };
  let stopping = false;
  let child: ChildProcess | undefined;
  const terminate = () => { stopping = true; child?.kill('SIGTERM'); };
  const interrupt = () => { stopping = true; child?.kill('SIGINT'); };
  process.once('SIGTERM', terminate);
  process.once('SIGINT', interrupt);
  const start = (argv: string[], mode: 'trial' | 'recovery' | 'normal'): ChildProcess => {
    const env = { ...process.env };
    if (mode === 'trial') env[applicationTrialEnvironment] = '1';
    if (mode === 'recovery') env[applicationRecoveryEnvironment] = '1';
    child = spawn(process.execPath, argv, {
      stdio: mode === 'trial' ? ['inherit', 'inherit', 'inherit', 'ipc'] : 'inherit', windowsHide: true, env,
    });
    return child;
  };
  try {
    // Verify the service profile separately so an unusable update directory cannot veto recovery.
    const state = await openHandoffState(handoff.state);
    let running: Promise<number> | undefined;
    try {
      const outcome = await supervise(state, handoff, launch, argv => start(argv, 'trial'), () => stopping);
      if (outcome?.kind === 'selected') running = outcome.exited;
      if (outcome?.kind === 'previous' && !stopping && await serviceIsVacant(state, launch)) {
        await state.verify();
        if (!stopping) running = exitCode(start(applicationLaunchArgs(launch), outcome.followSelection ? 'normal' : 'recovery'));
      }
    } finally { await state.close().catch(reportUpdateStorageCleanupFailure); }
    if (running) process.exitCode = await running;
  } finally {
    process.off('SIGTERM', terminate);
    process.off('SIGINT', interrupt);
  }
}

await main().catch(() => { process.stderr.write('helpra_design_update_start_failed\n'); process.exitCode = 1; });
