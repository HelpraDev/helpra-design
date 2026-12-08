import { lstatSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { access, cp, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { RenderRecord } from '../contracts/render.js';
import { observedEntry, selectPreviewOutput } from '../contracts/render-adapters.js';
import type { BuiltOutput } from './build.types.js';
import { DesignError } from '../contracts/common.js';
import { isMissing, readProjectFile, resolveProjectPath, sameFilesystemPath, validateCanonicalDirectory } from '../project/paths.js';
import { previewBuildsRoot, renderPreviewMember } from './preview-build-paths.js';
import { persistedBuiltOutputSchema, type PersistedBuiltOutput } from './build.schemas.js';
import { readPreviewManifestSync, resolvePreviewOutput, resolvePreviewOutputSync } from './preview-output-generation.js';

function decodeManifest(bytes: Buffer) {
 try { return persistedBuiltOutputSchema.parse(JSON.parse(bytes.toString('utf8'))); }
 catch { throw new DesignError('render_not_found', 'Preview manifest is invalid'); }
}

export function matchesOutputManifest(record: RenderRecord, output: PersistedBuiltOutput): boolean {
 return output.entryFile === renderPreviewMember(record) &&
  (output.renderId === undefined && output.dependencyDigest === undefined ||
   output.renderId === record.renderId && output.dependencyDigest === record.dependencyDigest);
}

export const replayOutputManifest = '.preview-replay.json';

export async function assertOutputExists(output: Pick<BuiltOutput, 'root' | 'files' | 'entryFile'>, signal?: AbortSignal): Promise<void> {
 if (!output.files.includes(output.entryFile)) throw new DesignError('render_not_found', 'Preview entry is missing from its manifest');
 const root = await validateCanonicalDirectory(output.root, { requireCanonical: true });
 for (const file of output.files) {
  signal?.throwIfAborted();
  const filename = await resolveProjectPath(root, file);
  if (!(await lstat(filename)).isFile()) throw new DesignError('render_not_found', 'Preview output contains an invalid file');
 }
}

export async function saveReplayManifest(record: RenderRecord, output: BuiltOutput): Promise<void> {
 const { root, ...metadata } = output;
 await writeFile(path.join(root, replayOutputManifest),
  JSON.stringify({ ...metadata, renderId: record.renderId, dependencyDigest: record.dependencyDigest }), { flag: 'wx' });
}

export async function saveOutputManifest(stateDir: string, record: RenderRecord, output: BuiltOutput): Promise<void> {
 const filename = path.join(stateDir, 'renders', record.renderId + '.output.json');
 const staging = filename + `.${randomUUID()}.tmp`;
 await writeFile(staging, JSON.stringify({ ...output, renderId: record.renderId, dependencyDigest: record.dependencyDigest }));
 await rename(staging, filename);
}

export async function cloneBuiltOutput(
 stateDir: string,
 sourceRecord: RenderRecord,
 sourceOutput: BuiltOutput,
 targetRecord: RenderRecord,
 signal: AbortSignal,
): Promise<BuiltOutput | undefined> {
 const sourceEntryPath = path.join(sourceOutput.root, sourceOutput.entryFile);
 await access(sourceEntryPath);
 const entryHtml = await readFile(sourceEntryPath, { encoding: 'utf8', signal });
 if (!entryHtml.includes(sourceRecord.renderId) || !entryHtml.includes(sourceRecord.channelId)) return undefined;
 const buildRoot = path.join(await previewBuildsRoot(stateDir, true), targetRecord.renderId);
 const outDir = path.join(buildRoot, 'output');
 await mkdir(buildRoot);
 try {
  signal.throwIfAborted();
  await cp(sourceOutput.root, outDir, {
   recursive: true,
   filter: filename => filename !== path.join(sourceOutput.root, replayOutputManifest),
  });
  const updatedHtml = entryHtml
   .replaceAll(sourceRecord.renderId, targetRecord.renderId)
   .replaceAll(sourceRecord.channelId, targetRecord.channelId);
  await writeFile(path.join(outDir, sourceOutput.entryFile), updatedHtml, { signal });
  return { ...sourceOutput, root: outDir };
 } catch (error) {
  await rm(buildRoot, { recursive: true, force: true });
  throw error;
 }
}

async function readPreviewOutput(state: string, record: RenderRecord) {
 const builds = await previewBuildsRoot(state);
 const root = await resolvePreviewOutput(path.join(builds, record.renderId));
 const options = { requireCanonicalRoot: true, maxBytes: 2 * 1024 ** 2 };
 const replay = await readProjectFile(root, replayOutputManifest, { ...options, internal: true }, decodeManifest)
  .catch((error: unknown) => { if (!isMissing(error)) throw error; });
 const manifest = replay ?? await readProjectFile(path.join(path.dirname(builds), 'renders'), record.renderId + '.output.json', options, decodeManifest);
 return { manifest, root, replay: replay !== undefined };
}

/** Historical diagnostic reader. Server issuance and serving use the provenance-checked reader. */
export async function loadPreviewOutput(state: string, record: RenderRecord): Promise<BuiltOutput> {
 const { manifest, root } = await readPreviewOutput(state, record);
 if (!matchesOutputManifest(record, manifest)) throw new DesignError('render_not_found', 'Output identity differs from the render');
 return { ...manifest, root };
}

function verifyOutputManifest(record: RenderRecord, manifest: PersistedBuiltOutput, root: string, replay: boolean): void {
 const selected = selectPreviewOutput(record.renderId, root);
 const source = replay ? { manifestSource: 'replay' as const, manifestRoot: root } : { manifestSource: 'legacy-output' as const };
 observedEntry(record, { ...manifest, root, ...source }, selected);
}

export async function loadVerifiedPreviewOutput(state: string, record: RenderRecord): Promise<BuiltOutput> {
 const { manifest, root, replay } = await readPreviewOutput(state, record);
 verifyOutputManifest(record, manifest, root, replay);
 return { ...manifest, root };
}

export function hasCompletePreviewOutput(state: string, record: RenderRecord): boolean {
 try {
  const root = resolvePreviewOutputSync(path.join(state, 'builds', record.renderId));
  let manifest;
  let replay = true;
  try { manifest = decodeManifest(readPreviewManifestSync(path.join(root, replayOutputManifest))); }
  catch (error) {
   if (!isMissing(error)) throw error;
   manifest = decodeManifest(readPreviewManifestSync(path.join(state, 'renders', record.renderId + '.output.json')));
   replay = false;
  }
  verifyOutputManifest(record, manifest, root, replay);
  return manifest.files.every(member => {
   const filename = path.join(root, member);
   return lstatSync(filename).isFile() && sameFilesystemPath(realpathSync(filename), filename);
  });
 } catch { return false; }
}
