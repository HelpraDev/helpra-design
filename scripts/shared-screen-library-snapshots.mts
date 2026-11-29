import { constants, type BigIntStats } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { contained, isMissing, resolveProjectPath } from '../src/project/paths.js';

interface PortableMember { file: string; stat: BigIntStats }

export async function ordinaryDirectory(directory: string): Promise<string> {
  await directoryIdentity(directory);
  return directory;
}

export async function directoryIdentity(directory: string): Promise<string> {
  const stat = await lstat(directory, { bigint: true });
  if (!stat.isDirectory() || await realpath(directory) !== directory) {
    throw new Error(`Expected an ordinary directory: ${directory}`);
  }
  return `${stat.dev}:${stat.ino}`;
}

async function exists(filename: string): Promise<boolean> {
  try { await lstat(filename); return true; } catch (error) { if (isMissing(error)) return false; throw error; }
}

export async function requireAbsent(directory: string): Promise<void> {
  if (await exists(directory)) throw new Error(`Destination already exists: ${directory}`);
}

export function pathsOverlap(left: string, right: string): boolean {
  return contained(left, right) || contained(right, left);
}

export async function candidatePath(input: string, requested: string, roots: readonly string[]): Promise<string> {
  const destination = path.resolve(requested);
  if (pathsOverlap(input, destination)) throw new Error('Choose a destination outside the input directory');
  if (roots.some(root => pathsOverlap(root, destination))) throw new Error('Choose a destination outside the project roots');
  await ordinaryDirectory(path.dirname(destination));
  return destination;
}

export async function prepareDirectory(destination: string, prepare: (stage: string) => Promise<void>): Promise<void> {
  await requireAbsent(destination);
  await withStage(path.dirname(destination), async stage => {
    await prepare(stage);
    await requireAbsent(destination);
    await rename(stage, destination);
  });
}

export async function withStage(parent: string, operation: (stage: string) => Promise<void>): Promise<void> {
  const stage = await mkdtemp(path.join(parent, '.share-screen-library-'));
  try { await operation(stage); } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

function portable(file: string): boolean {
  return file !== '.git' && file !== '.system' && file !== 'exports';
}

async function* portableTree(root: string, prefix = ''): AsyncGenerator<PortableMember> {
  const directory = path.join(root, prefix);
  for (const entry of (await readdir(directory)).sort()) {
    const file = prefix ? `${prefix}/${entry}` : entry;
    if (!portable(file)) continue;
    const stat = await lstat(path.join(root, file), { bigint: true });
    if (!stat.isFile() && !stat.isDirectory()) {
      throw new Error(`Expected an ordinary file or directory: ${path.basename(root)}/${file}`);
    }
    yield { file, stat };
    if (stat.isDirectory()) yield* portableTree(root, file);
  }
}

export async function assertNoEditorWrite(root: string, holdLock = false): Promise<void> {
  for (const file of holdLock ? ['.system/local/source-journal.json'] : ['.system/local/source.lock', '.system/local/source-journal.json']) {
    const filename = await resolveProjectPath(root, file, { internal: true });
    if (await exists(filename)) throw new Error(`${path.basename(root)}/${file}: editor source writes must finish or recover before synchronization`);
  }
}

function memberIdentity(stat: BigIntStats): string {
  const identity = `${stat.dev}:${stat.ino}:${stat.mode}`;
  return stat.isDirectory() ? identity : `${identity}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export async function copyPortableProject(root: string, staged: string): Promise<() => Promise<void>> {
  await assertNoEditorWrite(root);
  const rootIdentity = memberIdentity(await lstat(root, { bigint: true }));
  await mkdir(staged);
  const copied = new Map<string, string>();
  for await (const { file, stat } of portableTree(root)) {
    const target = path.join(staged, file);
    if (stat.isDirectory()) await mkdir(target);
    else await copyFile(path.join(root, file), target, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
    copied.set(file, memberIdentity(stat));
  }
  return async () => {
    const conflict = (file: string) => new Error(`Source changed while preparing the candidate: ${path.basename(root)}/${file}. Run again.`);
    if (rootIdentity !== memberIdentity(await lstat(root, { bigint: true }))) throw conflict('.');
    for await (const { file, stat } of portableTree(root)) {
      if (copied.get(file) !== memberIdentity(stat)) throw conflict(file);
      copied.delete(file);
    }
    for (const file of copied.keys()) throw conflict(file);
  };
}
