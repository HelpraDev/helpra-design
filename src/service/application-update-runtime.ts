import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import { releaseVersionSchema } from '../contracts/application-update.js';
import { DesignError } from '../contracts/design-error.js';
import { contained, entryStat, sameFilesystemPath } from '../project/paths.js';
import { transitionTooltipTokens } from '../render/transition-tooltip-tokens.js';
import { applicationPackage } from './application-update.js';

export const applicationTrialPreload = 'dist/service/application-update-trial.js';
const runtimeFiles = [
  'bin/helpra-design.mjs', 'dist/service/cli.js', 'dist/service/daemon-entry.js', 'dist/service/application-slot-lease.js', applicationTrialPreload,
];
const designIdentity = z.object({ name: z.literal(applicationPackage), version: releaseVersionSchema });
const uiPackage = '@helpra/ui';
const uiIdentity = z.object({ name: z.literal(uiPackage), exports: z.record(z.string(), z.unknown()) });

function unavailable(): never {
  throw new DesignError('update_unavailable', 'The release is missing a valid runtime file.');
}

async function ordinaryPath(root: string, relative: string, kind: 'directory' | 'file'): Promise<string | undefined> {
  let filename = root;
  const parts = relative.split('/');
  for (const [index, part] of parts.entries()) {
    filename = path.join(filename, part);
    const stat = await entryStat(filename);
    if (!stat) return;
    const isDirectory = index < parts.length - 1 || kind === 'directory';
    if (isDirectory ? !stat.isDirectory() : !stat.isFile()) unavailable();
  }
  if (!sameFilesystemPath(await realpath(filename), filename)) unavailable();
  return filename;
}

async function runtimeFile(root: string, relative: string, read: boolean): Promise<string> {
  const filename = await ordinaryPath(root, relative, 'file');
  if (!filename) unavailable();
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) unavailable();
    return read ? await file.readFile('utf8') : '';
  } finally { await file.close(); }
}

async function resolveUiTokens(renderDirectory: string): Promise<string> {
  const parent = pathToFileURL(path.join(renderDirectory, 'runtime-tooltip-tokens.js')).href;
  // Inherit the trial's NODE_OPTIONS. Keep the resolved spelling so the path check can see symlinks.
  const args = ['--input-type=module', '--experimental-import-meta-resolve', '--preserve-symlinks',
    '--eval', 'process.send(import.meta.resolve(process.argv[1], process.argv[2]));',
    '--', `${uiPackage}/tokens.css`, parent];
  const href = await new Promise<string | undefined>(finish => {
    const child = spawn(process.execPath, args, {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], timeout: 5000, killSignal: 'SIGKILL', windowsHide: true,
    });
    let target: string | undefined;
    child.on('message', message => { if (typeof message === 'string') target = message; });
    child.once('error', () => finish(undefined));
    child.once('close', code => finish(code === 0 ? target : undefined));
  });
  const resolved = href === undefined ? null : URL.parse(href);
  if (resolved?.protocol !== 'file:') unavailable();
  return fileURLToPath(resolved);
}

async function verifyUi(prefix: string, renderDirectory: string): Promise<void> {
  for (let from = renderDirectory; ; from = path.dirname(from)) {
    // Node itself skips a node_modules directory when constructing ancestor search paths.
    if (path.basename(from) !== 'node_modules') {
      const relative = path.relative(prefix, path.join(from, 'node_modules', uiPackage)).split(path.sep).join('/');
      const ui = await ordinaryPath(prefix, relative, 'directory');
      if (ui) {
        uiIdentity.parse(JSON.parse(await runtimeFile(ui, 'package.json', true)) as unknown);
        const target = await resolveUiTokens(renderDirectory);
        if (!contained(ui, target)) unavailable();
        const tokens = path.relative(ui, target).split(path.sep).join('/');
        transitionTooltipTokens(await runtimeFile(ui, tokens, true));
        return;
      }
    }
    if (from === prefix) unavailable();
  }
}

export async function verifyUpdateRuntime(prefix: string, version: string): Promise<void> {
  const root = await ordinaryPath(prefix, `node_modules/${applicationPackage}`, 'directory');
  if (!root) unavailable();
  const identity = designIdentity.parse(JSON.parse(await runtimeFile(root, 'package.json', true)) as unknown);
  if (identity.version !== version) unavailable();
  for (const relative of runtimeFiles) await runtimeFile(root, relative, false);
  const render = await ordinaryPath(root, 'dist/render', 'directory');
  if (!render) unavailable();
  await verifyUi(prefix, render);
}
