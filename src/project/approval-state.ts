import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { artboardApprovalSchema, type SetArtboardApprovalInput } from '../contracts/artboard-approval.js';
import { DesignError, hashSchema, idSchema } from '../contracts/common.js';
import type { ProjectTopology } from '../contracts/project.js';
import { atomicProjectWrite, hashBytes, isMissing, jsonText, readProjectBytes, resolveProjectPath } from './paths.js';

const file = '.system/review/artboard-approvals.json';
const schema = z.strictObject({
  version: z.literal(1),
  sequence: z.number().int().nonnegative(),
  approvals: z.record(idSchema, artboardApprovalSchema.nullable()),
  receipts: z.record(idSchema, z.strictObject({ fingerprint: hashSchema, sequence: z.number().int().nonnegative() })),
  sourceReceipts: z.record(idSchema, z.number().int().nonnegative()).optional(),
});
type State = z.infer<typeof schema>;

export function approvalRevision(state: State, topology: ProjectTopology): string {
  const legacy = topology.artboards.flatMap(({ value }) => value.approval && !Object.hasOwn(state.approvals, value.id)
    ? [[value.id, value.approval] as const] : []).sort(([left], [right]) => left.localeCompare(right));
  return hashBytes(JSON.stringify([state.sequence, state.approvals, legacy]));
}

export async function readApprovalState(root: string): Promise<State> {
  try {
    return schema.parse(JSON.parse((await readProjectBytes(root, file, true)).toString('utf8')));
  } catch (error) {
    if (isMissing(error)) return { version: 1, sequence: 0, approvals: {}, receipts: {} };
    throw new DesignError('review_unavailable', 'Saved artboard approval state could not be read');
  }
}

export async function assertApprovalStorageWritable(root: string): Promise<void> {
  await readApprovalState(root);
  const filename = await resolveProjectPath(root, file, { internal: true });
  const reviewDir = path.dirname(filename);
  const systemDir = path.dirname(reviewDir);
  // Atomic replacement writes beside the state file. Before the first review, check where its directories would be created.
  for (const directory of [reviewDir, systemDir, path.dirname(systemDir)]) {
    try {
      await access(directory, constants.W_OK | constants.X_OK);
      return;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  throw new DesignError('review_unavailable', 'Artboard approval storage is unavailable');
}

export function overlayApprovals(topology: ProjectTopology, state: State): ProjectTopology {
  return { ...topology, artboards: topology.artboards.map(entry => {
    if (!Object.hasOwn(state.approvals, entry.value.id)) return entry;
    const value = { ...entry.value };
    const approval = state.approvals[value.id];
    if (approval) value.approval = approval;
    else delete value.approval;
    return { ...entry, value };
  }) };
}

export async function writeClonedApprovals(root: string, state: State, topology: ProjectTopology): Promise<void> {
  const approvals = Object.fromEntries(topology.artboards.flatMap<[string, State['approvals'][string]]>(({ value: { id } }) => {
    if (!Object.hasOwn(state.approvals, id)) return [];
    const approval = state.approvals[id];
    if (!approval) return [[id, null]];
    const { status, updatedAt, updatedBy, note } = approval;
    return [[id, { status, updatedAt, updatedBy, note }]];
  }));
  if (Object.keys(approvals).length) {
    await atomicProjectWrite(root, file, jsonText({ version: 1, sequence: 0, approvals, receipts: {} } satisfies State), true);
  }
}

export async function storeMcpArtboardsInProgress(root: string, topology: ProjectTopology, ids: ReadonlySet<string>, receipt: string) {
  const state = await readApprovalState(root);
  if (Object.hasOwn(state.sourceReceipts ?? {}, receipt)) return;
  const changes = new Map<string, State['approvals'][string]>();
  const updatedAt = new Date().toISOString();
  for (const { value } of overlayApprovals(topology, state).artboards) {
    if (!ids.has(value.id) || value.approval?.status === 'in_progress') continue;
    changes.set(value.id, { ...value.approval, status: 'in_progress', updatedAt, updatedBy: 'agent' });
  }
  if (changes.size) {
    state.approvals = { ...state.approvals, ...Object.fromEntries(changes) };
    state.sequence++;
  }
  state.sourceReceipts = Object.fromEntries([
    ...Object.entries(state.sourceReceipts ?? {}).slice(-999),
    [receipt, state.sequence],
  ]);
  await atomicProjectWrite(root, file, jsonText(state), true);
  if (changes.size) return { topology: overlayApprovals(topology, state), ids: new Set(changes.keys()), reviewSequence: state.sequence };
}

export async function storeApprovalChange(root: string, topology: ProjectTopology, input: SetArtboardApprovalInput, actor: string) {
  const state = await readApprovalState(root);
  const ids = new Set(input.artboardIds ?? (input.artboardId ? [input.artboardId] : []));
  const currentReviewRevision = approvalRevision(state, topology);
  const fingerprint = hashBytes(JSON.stringify(input));
  const receipt = input.operationId !== undefined && Object.hasOwn(state.receipts, input.operationId) ? state.receipts[input.operationId] : undefined;
  if (receipt && receipt.fingerprint !== fingerprint) throw new DesignError('operation_conflict', 'Approval operation ID already used with different input');
  for (const id of ids) {
    if (!topology.artboards.some(({ value }) => value.id === id)) throw new DesignError('missing_reference', 'Unknown artboard approval target', { targetId: id });
  }
  if (!receipt) {
    if (input.expectedReviewRevision && input.expectedReviewRevision !== currentReviewRevision) {
      throw new DesignError('review_conflict', 'Artboard approvals changed', { currentReviewRevision });
    }
    const note = (input.note !== undefined ? input.note : input.comment)?.trim();
    const approval = input.status === null ? null : {
      status: input.status, updatedAt: new Date().toISOString(), updatedBy: input.updatedBy?.trim() || actor,
      ...(note ? { note } : {}), ...(input.attachmentIds?.length ? { attachmentIds: input.attachmentIds } : {}),
    };
    state.approvals = Object.fromEntries([...Object.entries(state.approvals), ...[...ids].map(id => [id, approval] as const)]);
    state.sequence++;
    if (input.operationId) {
      const receipts = Object.entries(state.receipts).sort((a, b) => a[1].sequence - b[1].sequence).slice(-999);
      state.receipts = Object.fromEntries([...receipts, [input.operationId, { fingerprint, sequence: state.sequence }]]);
    }
    await atomicProjectWrite(root, file, jsonText(state), true);
  }
  return { topology: overlayApprovals(topology, state), ids, changed: !receipt, reviewSequence: state.sequence, reviewRevision: approvalRevision(state, topology) };
}
