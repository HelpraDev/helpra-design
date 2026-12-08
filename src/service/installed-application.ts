import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { isNewerRelease, releaseVersionSchema, type UpdateMode } from '../contracts/application-update.js';
import { DesignError } from '../contracts/design-error.js';
import { entryStat } from '../project/paths.js';
import { applicationPackage, applicationRecoveryEnvironment, applicationRegistry, applicationVersion,
  createApplicationUpdates, type ApplicationUpdates } from './application-update.js';
import { managedApplicationState } from './application-slot-lease.js';
import { tryAcquireTrialStartup } from './application-update-owners.js';
import { applicationTrialPreload, verifyUpdateRuntime } from './application-update-runtime.js';
import { activeApplicationFile, reportUpdateStorageCleanupFailure, sameInstall, unverifiedSlot, UpdateStorage, updatesDirectory,
  type InstallIdentity, type UpdateHandoff } from './application-update-storage.js';
import { ensurePrivateDirectory, readPrivateFile } from './external/private-storage.js';

const execute = promisify(execFile);
const installationTimeoutMs = 180_000;
const packageIdentity = z.object({ name: z.literal(applicationPackage), version: releaseVersionSchema });

export interface ApplicationLaunch {
  entry: 'cli' | 'daemon';
  args: readonly string[];
}

function installedPackage(directory: string): string {
  return path.join(directory, 'node_modules', applicationPackage);
}

export function applicationTrialArgs(directory: string): string[] {
  const preload = path.join(installedPackage(directory), applicationTrialPreload);
  return ['--import', pathToFileURL(preload).href];
}

export async function installedApplicationEntry(directory: string, version: string, launch: ApplicationLaunch): Promise<string> {
  const root = installedPackage(directory);
  const entry = path.join(root, launch.entry === 'cli' ? 'bin/helpra-design.mjs' : 'dist/service/daemon-entry.js');
  if (await realpath(root) !== root || await realpath(entry) !== entry || !(await entryStat(entry))?.isFile()) {
    throw new DesignError('update_unavailable', 'The installed application entry is unavailable.');
  }
  const verified = packageIdentity.parse(JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')) as unknown);
  if (verified.version !== version) throw new DesignError('update_conflict', 'The installed application version did not match the release.');
  return entry;
}

function installerEnvironment(): NodeJS.ProcessEnv {
  const allowed = /^(path|systemroot|windir|comspec|pathext|home|userprofile|tmpdir|tmp|temp|node_options|node_extra_ca_certs|http_proxy|https_proxy|no_proxy)$/i;
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key)));
}

async function download(directory: string, version: string): Promise<void> {
  const cache = path.join(directory, 'npm-cache');
  const args = ['install', '--prefix', directory, '--registry', applicationRegistry, '--strict-ssl=true',
    '--userconfig', path.join(directory, 'npm-user'), '--globalconfig', path.join(directory, 'npm-global'),
    '--cache', cache, '--ignore-scripts', '--omit=dev', '--no-audit',
    '--no-fund', '--no-save', '--no-package-lock', `${applicationPackage}@${version}`];
  const npmCli = process.platform === 'win32' ? path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js') : undefined;
  await execute(npmCli ? process.execPath : 'npm', npmCli ? [npmCli, ...args] : args, {
    cwd: directory, env: installerEnvironment(), timeout: installationTimeoutMs, windowsHide: true,
  });
}

async function installVersion(storage: UpdateStorage, version: string, existing: InstallIdentity | undefined): Promise<InstallIdentity> {
  const staging = await storage.createStaging();
  let published = false;
  try {
    await download(staging.target, version);
    await storage.verify();
    await staging.verify();
    await verifyUpdateRuntime(staging.target, version);
    await storage.discardStaging(staging, true);
    const receipt = await storage.receipt(staging, version);
    if (existing) await storage.retire(existing);
    const install = await storage.publish(staging, receipt);
    published = true;
    return install;
  } finally {
    if (!published) await storage.discardStaging(staging).catch(() => process.stderr.write('helpra_design_update_cache_cleanup_failed\n'));
    await staging.close();
  }
}

export async function activeApplicationVersion(stateDir: string, mode: UpdateMode): Promise<string | undefined> {
  if (mode === 'kubernetes') return undefined;
  const directory = updatesDirectory(stateDir);
  if (!await entryStat(directory)) return undefined;
  await ensurePrivateDirectory(directory);
  const raw = await readPrivateFile(path.join(directory, activeApplicationFile), 64);
  const version = releaseVersionSchema.safeParse(raw);
  return version.success && isNewerRelease(version.data, applicationVersion) ? version.data : undefined;
}

const sourceMode = import.meta.url.endsWith('.ts');

export function applicationLaunchArgs(launch: ApplicationLaunch): string[] {
  const entry = launch.entry === 'cli' ? '../../bin/helpra-design.mjs' : sourceMode ? './daemon-entry.ts' : './daemon-entry.js';
  return [...(sourceMode && launch.entry === 'daemon' ? tsLoader() : []), fileURLToPath(new URL(entry, import.meta.url)), ...launch.args];
}

function tsLoader(): string[] {
  return ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href];
}

async function relaunch(args: string[]): Promise<void> {
  // Keep a managed parent's slot leased while its successor starts from that package.
  if (process.execve && !managedApplicationState) process.execve(process.execPath, [process.execPath, ...args]);
  const child = spawn(process.execPath, args, { stdio: 'inherit', windowsHide: true });
  const interrupt = () => child.kill('SIGINT');
  const stop = () => child.kill('SIGTERM');
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', stop);
  try {
    const [code] = await once(child, 'exit');
    process.exitCode = typeof code === 'number' ? code : 1;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', stop);
  }
}

export async function startInstalledApplication(stateDir: string, mode: UpdateMode, launch: ApplicationLaunch): Promise<boolean> {
  if (process.env[applicationRecoveryEnvironment] === '1') {
    Reflect.deleteProperty(process.env, applicationRecoveryEnvironment);
    return false;
  }
  const version = await activeApplicationVersion(stateDir, mode);
  if (version === undefined) return false;
  const entry = await installedApplicationEntry(path.join(updatesDirectory(stateDir), version), version, launch);
  await relaunch([entry, ...launch.args]);
  return true;
}

type PrepareRestart = () => {
  launch: ApplicationLaunch;
  close(): Promise<void>;
};

export function startupUpdates(stateDir: string, mode: UpdateMode, prepareRestart?: PrepareRestart): ApplicationUpdates {
  return createApplicationUpdates({ mode,
    prepareUpdate: prepareRestart && (version => prepareApplicationUpdate(stateDir, version, prepareRestart)) });
}

export async function prepareApplicationUpdate(stateDir: string, rawVersion: string, prepareRestart: PrepareRestart): Promise<() => Promise<void>> {
  const version = releaseVersionSchema.parse(rawVersion);
  const supervisor = fileURLToPath(new URL(sourceMode ? './application-update-entry.ts' : './application-update-entry.js', import.meta.url));
  if (!(await entryStat(supervisor))?.isFile()) throw new DesignError('update_unavailable', 'The application update launcher is missing.');
  const storage = await UpdateStorage.open(await realpath(stateDir));
  let releaseInstall: (() => void) | undefined;
  let releaseVersion: (() => void) | undefined;
  const release = async () => {
    try { releaseVersion?.(); }
    finally { try { releaseInstall?.(); } finally { await storage.close(); } }
  };
  try {
    releaseInstall = await storage.installLease();
    if (!releaseInstall) throw new DesignError('update_conflict', 'Another application update is in progress.');
    const existing = await storage.readInstall(version).catch(() => { throw unverifiedSlot(); });
    if (!existing && await storage.hasSlot(version)) throw unverifiedSlot();
    releaseVersion = await storage.versionLease(version, 'exclusive').catch(() => { throw unverifiedSlot(); });
    if (!releaseVersion) throw unverifiedSlot();
    const selected = await storage.inactiveSelection(version).catch(() => { throw unverifiedSlot(); });
    return async () => {
      let args: string[];
      let releaseStartup: (() => void) | undefined;
      try {
        const install = await installVersion(storage, version, existing);
        if (!sameInstall(await storage.readInstall(version), install) || await storage.selected() !== selected) throw unverifiedSlot();
        const { launch, close } = prepareRestart();
        const handoff: UpdateHandoff = { ...storage.handoffLocation, install, selected };
        args = [...(sourceMode ? tsLoader() : []), supervisor, JSON.stringify(handoff), launch.entry, ...launch.args];
        releaseStartup = await tryAcquireTrialStartup(storage.state);
        if (!releaseStartup) throw unverifiedSlot();
        await close();
      } finally {
        try { releaseStartup?.(); } catch { reportUpdateStorageCleanupFailure(); }
        await release().catch(reportUpdateStorageCleanupFailure);
      }
      await relaunch(args);
    };
  } catch (error) {
    await release();
    throw error;
  }
}

export async function installApplicationUpdate(stateDir: string, version: string, prepareRestart: PrepareRestart): Promise<void> {
  const install = await prepareApplicationUpdate(stateDir, version, prepareRestart);
  await install();
}
