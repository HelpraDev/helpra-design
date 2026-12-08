import { open, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { relativePathSchema } from '../contracts/common.js';
import { screenConflict } from './component-screen-versions.js';
import {
  entryStat, isDesignSystemPath, isForbiddenSourcePath, isMissing, readProjectBytes, replaceFile,
  resolveProjectPath, syncDirectory,
} from './paths.js';

const registry = '.system/local/screen-build-preserved.json';
const pending = '.system/local/screen-build-preserved.pending';
const local = { internal: true } as const;

export const screenOutputPathSchema = relativePathSchema.refine(file =>
  /\.(?:html?|css)$/iu.test(file) && !isForbiddenSourcePath(file) && !isDesignSystemPath(file) && !file.startsWith('exports/'));
export const preservedScreenOutputsSchema = z.strictObject({
  schemaVersion: z.literal(1), preservedExternalOutputs: z.array(screenOutputPathSchema),
});
const protectionSchema = preservedScreenOutputsSchema.extend({ protectAllOutputs: z.literal(true).optional() });

export interface ScreenOutputProtection {
  paths: ReadonlySet<string>;
  protectAllOutputs: boolean;
}

async function protectionFile(root: string, relative: string) {
  const filename = await resolveProjectPath(root, relative, local);
  const stat = await entryStat(filename);
  if (stat && !stat.isFile()) throw screenConflict('Expected an ordinary screen output protection file', relative);
  return { filename, exists: Boolean(stat) };
}

export async function screenOutputProtectionExists(root: string): Promise<boolean> {
  return (await protectionFile(root, registry)).exists || (await protectionFile(root, pending)).exists;
}

export async function readScreenOutputProtection(root: string): Promise<ScreenOutputProtection> {
  try {
    const contents = await readProjectBytes(root, registry, true);
    const { preservedExternalOutputs, protectAllOutputs = false } = protectionSchema.parse(JSON.parse(contents.toString('utf8')));
    return { paths: new Set(preservedExternalOutputs), protectAllOutputs };
  } catch (error) {
    if (isMissing(error)) return { paths: new Set(), protectAllOutputs: false };
    throw error;
  }
}

/** A writer can discard a temporary update left behind before its atomic rename. */
export async function clearPendingScreenOutputProtection(root: string): Promise<void> {
  const { filename, exists } = await protectionFile(root, pending);
  if (exists) {
    await rm(filename);
    await syncDirectory(path.dirname(filename));
  }
}

/** Caller holds source.lock. The registry outlives the screen build transaction directory. */
export async function writeScreenOutputProtection(root: string, { paths, protectAllOutputs }: ScreenOutputProtection): Promise<void> {
  await clearPendingScreenOutputProtection(root);
  const { filename, exists } = await protectionFile(root, registry);
  if (!paths.size && !protectAllOutputs) {
    if (exists) {
      await rm(filename);
      await syncDirectory(path.dirname(filename));
    }
    return;
  }
  const record = protectionSchema.parse({
    schemaVersion: 1,
    preservedExternalOutputs: [...paths].sort(),
    ...(protectAllOutputs ? { protectAllOutputs: true } : {}),
  });
  const temporary = await resolveProjectPath(root, pending, local);
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(record));
    await handle.sync();
  } finally { await handle.close(); }
  await replaceFile(temporary, filename);
  await syncDirectory(path.dirname(filename));
}

/** A marker without a journal can leave the affected paths unknown. */
export async function preserveScreenOutputs(root: string, files: readonly string[] | null): Promise<void> {
  if (files?.length === 0) return;
  const previous = await readScreenOutputProtection(root);
  await writeScreenOutputProtection(root, {
    paths: new Set([...previous.paths, ...(files ?? [])]),
    protectAllOutputs: previous.protectAllOutputs || files === null,
  });
}
