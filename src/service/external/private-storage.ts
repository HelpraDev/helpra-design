import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { externalError } from '../../contracts/external.js';
import { DEFAULT_DESIGN_HOME } from '../../project/design-workspace.js';
import { canonicalLocation, contained, entryStat, replaceFile, syncDirectory } from '../../project/paths.js';
import { verifyWindowsAcl } from './windows-acl.js';

const packageRoot = fileURLToPath(new URL('../../../', import.meta.url));

function alreadyExists(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'EEXIST';
}

async function verifyPrivate(filename: string, stat: Stats, kind: 'directory' | 'file', create = false): Promise<void> {
  if (kind === 'directory' ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) {
    throw externalError('external_storage_unsafe');
  }
  if (process.platform === 'win32') return verifyWindowsAcl(filename, kind, create);
  const mode = kind === 'directory' ? 0o700 : 0o600;
  if (stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== mode) throw externalError('external_storage_unsafe');
}

export async function inspectPrivateFile(filename: string): Promise<Stats | undefined> {
  const stat = await entryStat(filename);
  if (stat) await verifyPrivate(filename, stat, 'file');
  return stat;
}

export async function readPrivateFile(filename: string, maximumBytes: number): Promise<string | undefined> {
  const before = await inspectPrivateFile(filename);
  if (!before) return;
  const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (stat.dev !== before.dev || stat.ino !== before.ino || stat.size > maximumBytes) {
      throw externalError('external_storage_unsafe');
    }
    await verifyPrivate(filename, stat, 'file');
    const buffer = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > stat.size) throw externalError('external_storage_unsafe');
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
  } finally { await handle.close(); }
}

export async function writePrivateFile(filename: string, contents: string, committed?: () => void): Promise<void> {
  const temporary = `${filename}.${randomUUID()}.pending`;
  await inspectPrivateFile(filename);
  try {
    await createPrivateFile(temporary, contents);
    await replaceFile(temporary, filename);
    committed?.();
    await syncDirectory(path.dirname(filename));
  } finally {
    await rm(temporary, { force: true });
  }
}

export { syncDirectory } from '../../project/paths.js';

export async function verifyPrivateDirectory(directory: string): Promise<void> {
  await verifyPrivate(directory, await lstat(directory), 'directory');
}

export async function ensurePrivateDirectory(directory: string): Promise<void> {
  let created = false;
  try { await mkdir(directory, { mode: 0o700 }); created = true; }
  catch (error) { if (!alreadyExists(error)) throw error; }
  await verifyPrivate(directory, await lstat(directory), 'directory', created);
  if (created) await syncDirectory(path.dirname(directory));
}

export async function createPrivateFile(filename: string, contents = ''): Promise<void> {
  const handle = await open(filename, 'wx', 0o600);
  try {
    await verifyPrivate(filename, await handle.stat(), 'file');
    if (contents) await handle.writeFile(contents);
    await handle.sync();
  } finally { await handle.close(); }
}

export async function ensurePrivateFile(filename: string): Promise<void> {
  try {
    await createPrivateFile(filename);
    await syncDirectory(path.dirname(filename));
  } catch (error) {
    if (!alreadyExists(error)) throw error;
    if (!(await inspectPrivateFile(filename))) throw externalError('external_storage_unsafe');
  }
}

async function assertSeparateState(directory: string): Promise<void> {
  const excludedRoots = [packageRoot, DEFAULT_DESIGN_HOME, process.env.HELPRA_DESIGN_HOME, process.env.DESIGN_STATE_DIR,
    process.env.DESIGN_STORE_ROOT, process.env.DESIGN_SOURCE_EXPORT_DIR];
  for (const root of excludedRoots) {
    if (!root) continue;
    const absolute = path.resolve(root);
    const canonical = await canonicalLocation(absolute).catch(() => absolute);
    if (contained(canonical, directory)) throw externalError('external_state_conflict');
  }
  for (let current = directory; ; current = path.dirname(current)) {
    for (const marker of ['.git', 'design.manifest.json', 'registry.json', 'design-systems.json']) {
      if (await entryStat(path.join(current, marker))) throw externalError('external_state_conflict');
    }
    if (path.dirname(current) === current) break;
  }
}

export async function prepareExternalState(input: string): Promise<string> {
  const selected = path.resolve(input);
  const parent = await canonicalLocation(path.dirname(selected));
  const directory = path.join(parent, path.basename(selected));
  if (directory === path.parse(directory).root || process.platform === 'win32' && !/^[a-z]:\\$/i.test(path.parse(directory).root)) {
    throw externalError('external_state_conflict');
  }
  const existing = await entryStat(directory);
  if (existing && !existing.isDirectory()) throw externalError('external_storage_unsafe');
  await assertSeparateState(directory);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await ensurePrivateDirectory(directory);
  return directory;
}
