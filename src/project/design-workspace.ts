import { lstatSync } from 'node:fs';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DesignError } from '../contracts/common.js';

export const DEFAULT_DESIGN_HOME = path.join(os.homedir(), '.helpra', 'design');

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

export async function ensureDesignWorkspace(legacyDirectory?: string, env = process.env): Promise<ReturnType<typeof designWorkspace>> {
  const workspace = designWorkspace(legacyDirectory, env);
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
