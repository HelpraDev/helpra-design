import { lstatSync } from 'node:fs';
import { lstat, mkdir, opendir, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DesignError } from '../contracts/common.js';
import { canonicalLocation, contained, entryStat } from './paths.js';

export const DEFAULT_DESIGN_HOME = path.join(os.homedir(), '.helpra', 'design');
const externalStateBasename = 'external';

export const externalStateFiles = {
  database: 'design.sqlite',
  backups: 'backups',
  lease: 'instance-lease.sqlite',
  initialized: 'instance.initialized',
} as const;

export function sqliteSidecarFiles(filename: string): string[] {
  return ['-wal', '-shm', '-journal'].map(suffix => filename + suffix);
}

const externalOwnerFiles = [
  externalStateFiles.initialized,
  ...[externalStateFiles.database, externalStateFiles.lease].flatMap(filename => [filename, ...sqliteSidecarFiles(filename)]),
];
const externalBackupName = /^schema-(\d+)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function externalWorkspace(stateDir?: string): { root: string; state: string } {
  const root = path.join(path.dirname(DEFAULT_DESIGN_HOME), 'design-external');
  return { root, state: stateDir ? path.resolve(stateDir) : path.join(root, 'state', externalStateBasename) };
}

function legacyDefault(home: string, cwd: string): string | undefined {
  if (lstatSync(path.join(home, 'registry.json'), { throwIfNoEntry: false })) return undefined;
  const root = path.join(cwd, '.local', 'service');
  return lstatSync(path.join(root, 'registry.json'), { throwIfNoEntry: false })?.isFile() ? root : undefined;
}

export function designWorkspace(
  legacyDirectory?: string,
  env = process.env,
  defaults = { home: DEFAULT_DESIGN_HOME, cwd: process.cwd() },
) {
  const legacy = legacyDirectory || (!env.HELPRA_DESIGN_HOME && (env.DESIGN_STATE_DIR || legacyDefault(defaults.home, defaults.cwd)));
  const root = path.resolve(legacy || env.HELPRA_DESIGN_HOME || defaults.home);
  const state = path.join(root, 'state');
  return {
    root,
    projects: path.join(root, 'projects'),
    systems: path.join(root, 'systems'),
    registry: path.join(root, 'registry.json'),
    state,
    runtime: legacy ? root : state,
    uiSessions: path.join(state, 'ui-sessions'),
    daemonLock: path.join(state, 'daemon.lock'),
  };
}

export async function hasExternalBackup(backupDir: string, minimumSchemaVersion = 0): Promise<boolean> {
  if (!(await entryStat(backupDir))?.isDirectory()) return false;
  for await (const entry of await opendir(backupDir)) {
    if (!entry.isDirectory()) continue;
    const name = entry.name.startsWith('.') && entry.name.endsWith('.pending')
      ? entry.name.slice(1, -'.pending'.length) : entry.name;
    const version = externalBackupName.exec(name)?.[1];
    if (version !== undefined && Number(version) >= minimumSchemaVersion) return true;
  }
  return false;
}

async function hasExternalOwner(directory: string): Promise<boolean> {
  const files = await Promise.all(externalOwnerFiles.map(filename => entryStat(path.join(directory, filename))));
  return files.some(Boolean) || hasExternalBackup(path.join(directory, externalStateFiles.backups));
}

function externalStateConflict(): DesignError {
  return new DesignError('external_state_conflict', 'This directory belongs to Helpra Design external mode. Choose a separate state directory.');
}

export async function assertLegacyStateDirectories(...directories: (string | undefined)[]): Promise<void> {
  const visited = new Set<string>();
  const { root: externalRoot } = externalWorkspace();
  for (const input of directories) {
    if (!input) continue;
    const requested = path.resolve(input);
    let directory = await canonicalLocation(requested);
    if (contained(externalRoot, requested) || contained(externalRoot, directory)) throw externalStateConflict();
    // A registry in this parent would prevent the nested external state from opening.
    const externalChild = path.join(directory, externalStateBasename);
    if ((await entryStat(externalChild))?.isDirectory() && await hasExternalOwner(externalChild)) throw externalStateConflict();
    while (!visited.has(directory)) {
      visited.add(directory);
      if (await hasExternalOwner(directory)) throw externalStateConflict();
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  }
}

export async function ensureDesignWorkspace(legacyDirectory?: string, env = process.env): Promise<ReturnType<typeof designWorkspace>> {
  const workspace = designWorkspace(legacyDirectory, env);
  await assertLegacyStateDirectories(workspace.root, workspace.projects, workspace.systems, workspace.state, workspace.uiSessions);
  await mkdir(workspace.root, { recursive: true, mode: 0o700 });
  const root = await realpath(workspace.root);
  const canonical = workspace.runtime === workspace.root
    ? designWorkspace(root, {})
    : designWorkspace(undefined, { HELPRA_DESIGN_HOME: root });
  for (const dir of [canonical.projects, canonical.systems, canonical.state, canonical.uiSessions]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const entry = await lstat(dir);
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      throw new DesignError('symlink_escape', 'Helpra Design workspace folders must be ordinary directories.');
    }
  }
  return canonical;
}
