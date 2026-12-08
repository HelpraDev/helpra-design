import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rename, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { isNewerRelease, releaseVersionSchema, type UpdateMode } from '../contracts/application-update.js';
import { DesignError } from '../contracts/design-error.js';
import { tryAcquireFileLease } from '../project/file-lease.js';
import { entryStat } from '../project/paths.js';
import { applicationPackage, applicationRegistry, applicationVersion, createApplicationUpdates, type ApplicationUpdates } from './application-update.js';
import { ensurePrivateDirectory, readPrivateFile } from './external/private-storage.js';

const execute = promisify(execFile);
const installationTimeoutMs = 180_000;
const packageIdentity = z.object({ name: z.literal(applicationPackage), version: releaseVersionSchema });
export const activeApplicationFile = 'active-version';

export interface ApplicationLaunch {
  entry: 'cli' | 'daemon';
  args: readonly string[];
}

function updatesDirectory(stateDir: string): string { return path.join(stateDir, 'application-updates'); }

export async function installedApplicationEntry(directory: string, version: string, launch: ApplicationLaunch): Promise<string> {
  const root = path.join(directory, 'node_modules', ...applicationPackage.split('/'));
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
  await rm(cache, { recursive: true, force: true });
}

async function installVersion(directory: string, version: string, launch: ApplicationLaunch): Promise<string> {
  const destination = path.join(directory, version);
  if (await entryStat(destination)) return installedApplicationEntry(destination, version, launch);
  const staging = await mkdtemp(path.join(directory, '.install-'));
  try {
    await download(staging, version);
    await installedApplicationEntry(staging, version, launch);
    await rename(staging, destination);
    return installedApplicationEntry(destination, version, launch);
  } finally { await rm(staging, { recursive: true, force: true }); }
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
  if (process.execve) process.execve(process.execPath, [process.execPath, ...args]);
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
  const version = await activeApplicationVersion(stateDir, mode);
  if (version === undefined) return false;
  const entry = await installedApplicationEntry(path.join(updatesDirectory(stateDir), version), version, launch);
  await relaunch([entry, ...launch.args]);
  return true;
}

export function startupUpdates(stateDir: string, mode: UpdateMode, prepareRestart?: () => {
  launch: ApplicationLaunch;
  close(): Promise<void>;
}): ApplicationUpdates {
  return createApplicationUpdates({ mode, update: prepareRestart && (version => installApplicationUpdate(stateDir, version, prepareRestart)) });
}

export async function installApplicationUpdate(stateDir: string, rawVersion: string, prepareRestart: () => {
  launch: ApplicationLaunch;
  close(): Promise<void>;
}): Promise<void> {
  const version = releaseVersionSchema.parse(rawVersion);
  const directory = updatesDirectory(await realpath(stateDir));
  const supervisor = fileURLToPath(new URL(sourceMode ? './application-update-entry.ts' : './application-update-entry.js', import.meta.url));
  if (!(await entryStat(supervisor))?.isFile()) throw new DesignError('update_unavailable', 'The application update launcher is missing.');
  await ensurePrivateDirectory(directory);
  const unlock = await tryAcquireFileLease(path.join(directory, 'install.lease'));
  if (!unlock) throw new DesignError('update_conflict', 'Another application update is in progress.');
  let launch: ApplicationLaunch;
  try {
    await installVersion(directory, version, prepareRestart().launch);
    const restart = prepareRestart();
    launch = restart.launch;
    await restart.close();
  } finally { unlock(); }
  await relaunch([...(sourceMode ? tsLoader() : []), supervisor, directory, version, launch.entry, ...launch.args]);
}
