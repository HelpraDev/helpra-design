import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { artboardApprovalSchema, type SetArtboardApprovalInput } from '../contracts/artboard-approval.js';
import { DesignError, hashSchema, idSchema, revisionSchema } from '../contracts/common.js';
import type { ProjectTopology } from '../contracts/project.js';
import type { FileCache } from './file-cache.js';
import { atomicProjectWrite, hashBytes, isMissing, jsonText, readProjectBytes, readProjectFile, resolveProjectPath } from './paths.js';
import { approvalVersion, checkApprovalVersion, supersededApprovalDetails } from './approval-version.js';
import { ownProperty } from '../shared/own-property.js';

const approvalStateKey = {};
const approvalReceiptLimit = 1000;

export const legacyApprovalPath = '.system/review/artboard-approvals.json';
const approvalNoteReceiptSchema = z.strictObject({
  artboardId: idSchema,
  contentRevision: revisionSchema,
  reviewRevision: revisionSchema,
  approval: artboardApprovalSchema,
  approvalSequence: z.number().int().nonnegative().optional(),
});
export const legacyApprovalStateSchema = z.strictObject({
  version: z.literal(1),
  sequence: z.number().int().nonnegative(),
  approvals: z.record(idSchema, artboardApprovalSchema.nullable()),
  receipts: z.record(idSchema, z.strictObject({
    fingerprint: hashSchema,
    sequence: z.number().int().nonnegative(),
    note: approvalNoteReceiptSchema.optional(),
  })),
  sourceReceipts: z.record(idSchema, z.number().int().nonnegative()).optional(),
  approvalVersions: z.record(idSchema, z.number().int().nonnegative()).optional(),
  checkpointRevisions: z.record(idSchema, revisionSchema).optional(),
});
export type LegacyApprovalState = z.infer<typeof legacyApprovalStateSchema>;
type State = LegacyApprovalState;
type PersistApproval = (before: State, after: State) => Promise<void>;

export function approvalRevision(state: State, topology: ProjectTopology): string {
  const legacy = topology.artboards.flatMap(({ value }) => value.approval && !Object.hasOwn(state.approvals, value.id)
    ? [[value.id, value.approval] as const] : []).sort(([left], [right]) => left.localeCompare(right));
  return hashBytes(JSON.stringify([state.sequence, state.approvals, legacy]));
}

export async function readApprovalState(root: string, cache?: FileCache): Promise<State> {
  try {
    if (cache) {
      return await readProjectFile(
        root,
        legacyApprovalPath,
        { internal: true, memo: { cache, key: approvalStateKey } },
        (bytes) => legacyApprovalStateSchema.parse(JSON.parse(bytes.toString('utf8'))),
      );
    }
    return legacyApprovalStateSchema.parse(JSON.parse((await readProjectBytes(root, legacyApprovalPath, true)).toString('utf8')));
  } catch (error) {
    if (isMissing(error)) return { version: 1, sequence: 0, approvals: {}, receipts: {} };
    throw new DesignError('review_unavailable', 'Saved artboard approval state could not be read');
  }
}

export async function assertApprovalStorageWritable(root: string): Promise<void> {
  await readApprovalState(root);
  const filename = await resolveProjectPath(root, legacyApprovalPath, { internal: true });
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
    await atomicProjectWrite(root, legacyApprovalPath, jsonText({ version: 1, sequence: 0, approvals, receipts: {} } satisfies State), true);
  }
}

export async function storeMcpArtboardsInProgress(root: string, topology: ProjectTopology, ids: ReadonlySet<string>, receipt: string,
  persist?: PersistApproval) {
  const state = await readApprovalState(root);
  if (Object.hasOwn(state.sourceReceipts ?? {}, receipt)) return;
  const before = { ...state };
  const changes = new Map<string, State['approvals'][string]>();
  const updatedAt = new Date().toISOString();
  for (const { value } of overlayApprovals(topology, state).artboards) {
    if (!ids.has(value.id) || value.approval?.status === 'in_progress') continue;
    changes.set(value.id, { ...value.approval, status: 'in_progress', updatedAt, updatedBy: 'agent' });
  }
  if (changes.size) {
    state.approvals = { ...state.approvals, ...Object.fromEntries(changes) };
    state.sequence++;
    state.approvalVersions = { ...state.approvalVersions, ...Object.fromEntries([...changes.keys()].map(id => [id, state.sequence])) };
  }
  state.sourceReceipts = Object.fromEntries([
    ...Object.entries(state.sourceReceipts ?? {}).slice(-999),
    [receipt, state.sequence],
  ]);
  if (persist) await persist(before, state);
  else await atomicProjectWrite(root, legacyApprovalPath, jsonText(state), true);
  if (changes.size) return { topology: overlayApprovals(topology, state), ids: new Set(changes.keys()), reviewSequence: state.sequence };
}

export function approvalOperationFingerprint(input: SetArtboardApprovalInput): string {
  return hashBytes(JSON.stringify(input));
}

function coversApprovalAttempt(state: State, observedSequence?: number): boolean {
  const receipts = Object.values(state.receipts);
  if (receipts.length < approvalReceiptLimit) return true;
  // When the journal is full, an absent receipt is conclusive only above its retention floor.
  return observedSequence !== undefined && observedSequence <= state.sequence &&
    receipts.some(receipt => receipt.sequence <= observedSequence);
}

export async function storeApprovalChange(root: string, topology: ProjectTopology, currentRevision: string, input: SetArtboardApprovalInput, actor: string,
  persist?: PersistApproval) {
  const state = await readApprovalState(root);
  const ids = new Set(input.artboardIds ?? (input.artboardId ? [input.artboardId] : []));
  const currentReviewRevision = approvalRevision(state, topology);
  const fingerprint = approvalOperationFingerprint(input);
  const receipt = input.operationId === undefined ? undefined : ownProperty(state.receipts, input.operationId);
  let savedApprovalReviewRevision = receipt?.note?.reviewRevision;
  if (receipt && receipt.fingerprint !== fingerprint) throw new DesignError('operation_conflict', 'Approval operation ID already used with different input');
  const sourceChanged = input.expectedRevision !== undefined && input.expectedRevision !== currentRevision;
  const sourceConflict = () => new DesignError('source_conflict', 'Source changed before updating artboard approval', { currentRevision });
  const artboards = new Map(topology.artboards.map(({ value }) => [value.id, value]));
  for (const id of ids) {
    if (artboards.has(id)) continue;
    if (!receipt && sourceChanged) throw sourceConflict();
    throw new DesignError('missing_reference', 'Unknown artboard approval target', { targetId: id });
  }
  if (!receipt) {
    const before = { ...state };
    const observedSequence = input.observedApprovalReviewSequence;
    const absentOperationId = input.operationId && coversApprovalAttempt(state, observedSequence) ? input.operationId : undefined;
    if (sourceChanged && !absentOperationId) throw sourceConflict();
    if (input.artboardId && input.expectedArtboardApprovalVersion) {
      const id = input.artboardId;
      const saved = ownProperty(state.approvals, id);
      const savedSequence = ownProperty(state.approvalVersions, id);
      // An embedded approval can revert with the source. Only a newer saved approval proves supersession.
      const newerSave = saved !== undefined && savedSequence !== undefined && observedSequence !== undefined && savedSequence > observedSequence;
      if (!sourceChanged || newerSave) {
        const current = saved === undefined ? artboards.get(id)?.approval : saved;
        checkApprovalVersion(input.expectedArtboardApprovalVersion, approvalVersion(current, savedSequence), absentOperationId);
      }
    }
    if (sourceChanged) throw sourceConflict();
    if (input.expectedReviewRevision && input.expectedReviewRevision !== currentReviewRevision) {
      throw new DesignError('review_conflict', 'Artboard approvals changed', {
        currentReviewRevision, ...supersededApprovalDetails(absentOperationId),
      });
    }
    const note = (input.note !== undefined ? input.note : input.comment)?.trim();
    const approval = input.status === null ? null : {
      status: input.status, updatedAt: new Date().toISOString(), updatedBy: input.updatedBy?.trim() || actor,
      ...(note ? { note } : {}), ...(input.attachmentIds?.length ? { attachmentIds: input.attachmentIds } : {}),
    };
    state.approvals = Object.fromEntries([...Object.entries(state.approvals), ...[...ids].map(id => [id, approval] as const)]);
    const checkpoints = new Map(Object.entries(state.checkpointRevisions ?? {}));
    for (const id of ids) {
      if (approval) checkpoints.set(id, currentRevision);
      else checkpoints.delete(id);
    }
    state.checkpointRevisions = Object.fromEntries(checkpoints);
    state.sequence++;
    state.approvalVersions = { ...state.approvalVersions, ...Object.fromEntries([...ids].map(id => [id, state.sequence])) };
    if (input.operationId) {
      const snapshot = input.artboardId && input.expectedRevision && approval && (approval.note || approval.attachmentIds?.length)
        ? { artboardId: input.artboardId, contentRevision: input.expectedRevision, reviewRevision: approvalRevision(state, topology),
          approval, approvalSequence: state.sequence }
        : undefined;
      const receipts = Object.entries(state.receipts).sort((a, b) => a[1].sequence - b[1].sequence).slice(1 - approvalReceiptLimit);
      state.receipts = Object.fromEntries([...receipts, [input.operationId, { fingerprint, sequence: state.sequence, note: snapshot }]]);
      savedApprovalReviewRevision = snapshot?.reviewRevision;
    }
    if (persist) await persist(before, state);
    else await atomicProjectWrite(root, legacyApprovalPath, jsonText(state), true);
  }
  return { topology: overlayApprovals(topology, state), ids, changed: !receipt, reviewSequence: state.sequence,
    reviewRevision: approvalRevision(state, topology), savedApprovalReviewRevision, approvalVersions: state.approvalVersions };
}
