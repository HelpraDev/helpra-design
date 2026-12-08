import { createHash } from 'node:crypto';
import { resolvePreviewOutput } from './preview-output-generation.js';
import path from 'node:path';
import { renderRecordSchema, type RenderRecord } from '../contracts/render.js';
import { DesignError } from '../contracts/common.js';
import type { WorkspaceService } from '../contracts/project.js';
import { isMissing, readProjectFile } from '../project/paths.js';
import { readSnapshotTopology } from '../project/snapshot-topology.js';
import { persistedBuiltOutputSchema } from './build.schemas.js';
import { assertOutputExists, matchesOutputManifest, replayOutputManifest } from './preview-output-store.js';
import type { RendererOptions } from './renderer.types.js';

export interface CurrentCandidate {
 record: RenderRecord;
 key: string;
 createdAt: number;
 digest: string;
}

export async function readPreviewCandidate(build: string, id: string, signal: AbortSignal): Promise<CurrentCandidate | undefined> {
 const renders = path.join(path.dirname(path.dirname(build)), 'renders');
 const options = { requireCanonicalRoot: true, maxBytes: 2 * 1024 ** 2, signal };
 const record = await readProjectFile(renders, id + '.json', options,
  bytes => renderRecordSchema.safeParse(JSON.parse(bytes.toString('utf8')) as unknown)).catch((error: unknown) => {
   if (!isMissing(error)) throw error;
  });
 if (record && (!record.success || record.data.renderId !== id)) throw new Error('Unverified preview metadata');
 if (!record?.success || record.data.status !== 'ready' || !record.data.previewUrl) return;
 const { workingCopyId, projectId, artboardId } = record.data;
 const createdAt = Date.parse(record.data.createdAt);
 return { record: record.data, key: JSON.stringify([projectId, workingCopyId, artboardId]),
  createdAt: Number.isFinite(createdAt) ? createdAt : 0,
  digest: createHash('sha256').update(JSON.stringify(record.data)).digest('hex') };
}

/** The sweep verifies potential defaults in rank order, on its isolated worker. */
export async function verifyPreviewCandidate(build: string, id: string, signal: AbortSignal): Promise<string | undefined> {
 const candidate = await readPreviewCandidate(build, id, signal);
 if (!candidate || !Number.isFinite(Date.parse(candidate.record.createdAt))) return;
 const renders = path.join(path.dirname(path.dirname(build)), 'renders');
 const options = { requireCanonicalRoot: true, maxBytes: 2 * 1024 ** 2, signal };
 try {
  const root = await resolvePreviewOutput(build);
  const decode = (bytes: Buffer) => persistedBuiltOutputSchema.safeParse(JSON.parse(bytes.toString('utf8')));
  const replay = await readProjectFile(root, replayOutputManifest, { ...options, internal: true }, decode)
   .catch((error: unknown) => { if (!isMissing(error)) throw error; });
  const output = replay ?? await readProjectFile(renders, id + '.output.json', options, decode);
  if (!output.success || !matchesOutputManifest(candidate.record, output.data)) return;
  await assertOutputExists({ ...output.data, root }, signal);
  if (!output.data.renderId) {
   const { verifiesPreviewSdk } = await import('./preview-sdk-identity.js');
   if (!await readProjectFile(root, output.data.entryFile, { ...options, maxBytes: 4 * 1024 ** 2 },
    bytes => verifiesPreviewSdk(bytes, candidate.record))) return;
  }
  return candidate.digest;
 } catch (error) {
  if (isMissing(error) || error instanceof SyntaxError || error instanceof DesignError) return;
  throw error;
 }
}

export type TopologyDecision = 'preferred' | 'alternate' | 'removed' | 'unknown';
type TopologyPorts = Pick<RendererOptions, 'publishedRevision' | 'mode'> & { workspace: WorkspaceService };

export function currentPreviewTopology({ workspace, publishedRevision, mode }: TopologyPorts, signal: AbortSignal) {
 const read = async (workingCopyId: string) => {
  const revision = await publishedRevision?.(workingCopyId);
  if (mode === 'server' && !revision) return;
  const reader = await workspace.openSnapshot(workingCopyId, revision, { readOnly: true, requireSaved: mode === 'server', signal });
  const { manifest, topology } = await readSnapshotTopology(reader);
  return { project: manifest.projectId, revision: reader.record.contentRevision, visibility: reader.visibilityVersion, artboards: new Map(topology.artboards.map(({ value }) => [value.id, value])) };
 };
 // The sweep shares a trusted topology read across every cached scene of a working copy.
 const copies = new Map<string, ReturnType<typeof read>>();
 return async (record: RenderRecord): Promise<TopologyDecision> => {
  const { workingCopyId, projectId, artboardId } = record;
  try {
   if (workspace.findWorkingCopy && workspace.findWorkingCopy(workingCopyId)?.projectId !== projectId) return 'removed';
   let pending = copies.get(workingCopyId);
   if (!pending) {
    pending = read(workingCopyId);
    copies.set(workingCopyId, pending);
    if (copies.size > 32) {
     const oldest = copies.keys().next();
     if (!oldest.done) copies.delete(oldest.value);
    }
   }
   const live = await pending;
   if (!live || live.project !== projectId) return 'unknown';
   const board = live.artboards.get(artboardId);
   if (!board) return 'removed';
   return record.contentRevision === live.revision && record.theme === board.theme &&
    record.scenario === board.scenario.id && record.viewport.width === board.viewport.width &&
    record.viewport.height === board.viewport.height &&
    (record.visibilityVersion ?? 1) === (live.visibility ?? 1) ? 'preferred' : 'alternate';
  } catch { return 'unknown'; }
 };
}
