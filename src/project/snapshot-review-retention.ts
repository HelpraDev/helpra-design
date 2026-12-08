import { opendir } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { revisionSchema } from '../contracts/common.js';
import { isMissing, readProjectFile, resolveProjectPath } from './paths.js';
import { workflowCheckpointRevisions } from './workflow/history-references.js';
import { readExistingLocalWorkflow } from './workflow/local-store.js';

const revision = z.object({ contentRevision: revisionSchema });
const status = z.enum(['open', 'addressed', 'resolved']);
const thread = z.object({
  status, observed: revision, addressed: revision.optional(), originalCapture: revision.optional(),
  extensions: z.object({ drawingLayerObservations: z.array(revision).optional() }).optional(),
});
const approval = z.looseObject({ status: z.string() });
const approvalState = z.object({
  approvals: z.record(z.string(), approval.nullable()),
  approvalVersions: z.record(z.string(), z.number()).optional(),
  checkpointRevisions: z.record(z.string(), revisionSchema).optional(),
  receipts: z.record(z.string(), z.object({
    sequence: z.number().int().nonnegative(),
    note: revision.extend({ artboardId: z.string(), approvalSequence: z.number().optional(), approval }).optional(),
  })),
});

async function read<T>(root: string, path: string, schema: z.ZodType<T>): Promise<T> {
  return readProjectFile(root, path, { internal: true, maxBytes: 16 * 1024 * 1024 },
    bytes => schema.parse(JSON.parse(bytes.toString('utf8'))));
}

export async function activeThreadRevisions(root: string, signal?: AbortSignal): Promise<Set<string>> {
  const protectedRevisions = new Set<string>();
  const threads = '.system/review/threads';
  const directory = await resolveProjectPath(root, threads, { internal: true });
  const handle = await opendir(directory).catch(error => { if (!isMissing(error)) throw error; });
  if (handle) {
    for await (const entry of handle) {
      signal?.throwIfAborted();
      if (!entry.name.endsWith('.json')) continue;
      const value = await read(root, `${threads}/${entry.name}`, thread).catch(error => {
        if (!isMissing(error)) throw error;
      });
      if (!value || value.status === 'resolved') continue;
      for (const reference of [value.observed, value.addressed, value.originalCapture, ...(value.extensions?.drawingLayerObservations ?? [])]) {
        if (reference) protectedRevisions.add(reference.contentRevision);
      }
    }
  }
  return protectedRevisions;
}

export async function activeReviewRevisions(root: string, external?: () => Promise<string[]>): Promise<Set<string>> {
  const workflow = external ? await external() : await readExistingLocalWorkflow(root, workflowCheckpointRevisions);
  const protectedRevisions = await activeThreadRevisions(root);
  for (const revision of workflow ?? []) protectedRevisions.add(revision);
  const state = await read(root, '.system/review/artboard-approvals.json', approvalState).catch(error => {
    if (!isMissing(error)) throw error;
  });
  if (state) {
    for (const [artboardId, contentRevision] of Object.entries(state.checkpointRevisions ?? {})) {
      if (state.approvals[artboardId]) protectedRevisions.add(contentRevision);
    }
    const latest = new Map<string, { sequence: number; contentRevision: string }>();
    for (const { note, sequence } of Object.values(state.receipts)) {
      if (!note || !Object.hasOwn(state.approvals, note.artboardId) || !isDeepStrictEqual(state.approvals[note.artboardId], note.approval)) continue;
      if (state.checkpointRevisions?.[note.artboardId]) continue;
      const version = state.approvalVersions?.[note.artboardId];
      if (version !== undefined && version !== (note.approvalSequence ?? sequence)) continue;
      if (sequence > (latest.get(note.artboardId)?.sequence ?? -1)) latest.set(note.artboardId, { sequence, contentRevision: note.contentRevision });
    }
    for (const { contentRevision } of latest.values()) protectedRevisions.add(contentRevision);
  }
  return protectedRevisions;
}
