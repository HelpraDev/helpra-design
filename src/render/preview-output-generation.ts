import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, readdir, rename } from 'node:fs/promises';
import path from 'node:path';
import { DesignError } from '../contracts/common.js';
import { isMissing, readProjectFile, sameFilesystemPath, validateCanonicalDirectory } from '../project/paths.js';
import { publishPreviewState } from './preview-state-file.js';
import { withQuarantineEntry } from './preview-quarantine-lock.js';

export const outputPointer = '.preview-output';
export const generationPattern = /^output\.g-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const legacyOutput = 'output';

function generation(bytes: Buffer): string {
 const value = bytes.toString('utf8');
 if (!generationPattern.test(value)) throw new DesignError('render_not_found', 'Preview output generation is invalid');
 return value;
}

export async function resolvePreviewOutput(build: string): Promise<string> {
 const name = await readProjectFile(build, outputPointer, { internal: true, requireCanonicalRoot: true, maxBytes: 64 }, generation)
  .catch((error: unknown) => { if (isMissing(error)) return legacyOutput; throw error; });
 return name === legacyOutput ? path.join(build, name) : path.join(build, name, legacyOutput);
}

export function resolvePreviewOutputSync(build: string): string {
 const pointer = path.join(build, outputPointer);
 try { return path.join(build, generation(readPreviewManifestSync(pointer, 64)), legacyOutput); }
 catch (error) { if (isMissing(error)) return path.join(build, legacyOutput); throw error; }
}

export function readPreviewManifestSync(filename: string, limit = 2 * 1024 ** 2): Buffer {
 const stat = lstatSync(filename);
 if (!stat.isFile() || stat.size > limit || !sameFilesystemPath(realpathSync(filename), filename)) {
  throw new DesignError('render_not_found', 'Preview manifest is unavailable');
 }
 return readFileSync(filename);
}

export async function activatePreviewOutput(builds: string, id: string, staged: string): Promise<string> {
 return withQuarantineEntry(builds, id, async () => {
  const build = path.join(builds, id);
  await mkdir(build, { recursive: true });
  await validateCanonicalDirectory(build, { requireCanonical: true });
  const name = 'output.g-' + randomUUID();
  const destination = path.join(build, name);
  await rename(path.dirname(staged), destination);
  await publishPreviewState(path.join(build, outputPointer), name);
  return path.join(destination, legacyOutput);
 });
}

/** Retire a generation into an ordinary unpinned build for the cache sweeper. */
async function retirePreviewOutput(builds: string, output: string): Promise<void> {
 await validateCanonicalDirectory(output, { requireCanonical: true });
 const retired = path.join(builds, 'render-' + randomUUID());
 await mkdir(retired, { mode: 0o700 });
 await rename(output, path.join(retired, legacyOutput));
}

/** Both HTTP readers and new generations select a root before retired files can move. */
export function retireUnusedPreviewOutputs(builds: string, id: string, cachedRoot: () => string | undefined): Promise<boolean> {
 return withQuarantineEntry(builds, id, async () => {
  const build = path.join(builds, id);
  const selected = await resolvePreviewOutput(build);
  const cached = cachedRoot();
  let moved = false;
  for (const { name } of await readdir(build, { withFileTypes: true }).then(entries => entries.filter(entry => entry.isDirectory()))) {
   if (name !== legacyOutput && !generationPattern.test(name)) continue;
   const directory = path.join(build, name);
   const output = name === legacyOutput ? directory : path.join(directory, legacyOutput);
   if (output === selected || output === cached) continue;
   await retirePreviewOutput(builds, directory);
   moved = true;
  }
  return moved;
 });
}
