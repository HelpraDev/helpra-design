import { useSyncExternalStore } from 'react';
import { z } from 'zod';
import { setArtboardApprovalInputSchema, artboardApprovalCountsSchema, artboardApprovalItemSchema, type SetArtboardApprovalInput } from '../../contracts/artboard-approval.js';
import { externalApprovalCommentRequestSchema, approvalCommentResultSchema } from '../../contracts/approval-comment.js';
import { idSchema, revisionSchema } from '../../contracts/common.schemas.js';
import { MAX_REVIEW_ATTACHMENTS, reviewImageSchema, type ReviewImage } from '../../contracts/review-image.js';
import { setArtboardWorkflowSchema, workflowReviewSchema, type SetArtboardWorkflow } from '../../contracts/workflow.js';
import { dispatchSaved } from '../agentDelivery.js';
import type { DesignClient } from '../api.js';
import { ApiError } from '../ApiError.js';
import { deliveryIntentSchema } from '../commentDeliveryFailures.js';
import { commentPoolStore } from '../commentPoolState.js';
import { commentSaveTimeoutMs } from '../commentDeadline.js';

export const approvalMutationSchema = z.object({
  workingCopyId: z.string(), previousRevision: revisionSchema, contentRevision: revisionSchema,
  reviewSequence: z.number().int().nonnegative(),
  updated: z.array(artboardApprovalItemSchema), counts: artboardApprovalCountsSchema,
});
const approvalReceiptSchema = approvalMutationSchema.extend({
  reviewRevision: revisionSchema,
  savedApprovalReviewRevision: revisionSchema.optional(),
});

const legacyOperation = { approvalOperation: setArtboardApprovalInputSchema };
const workflowOperation = { workflowOperation: setArtboardWorkflowSchema };
type SavedOperation = { approvalOperation: SetArtboardApprovalInput } | { workflowOperation: SetArtboardWorkflow };
const approvalIntentSchema = z.union([deliveryIntentSchema, z.strictObject({ poolCanvasId: idSchema })]);
export type ApprovalNoteIntent = z.infer<typeof approvalIntentSchema>;
const draftSchema = z.strictObject({ text: z.string().max(2000), images: z.array(reviewImageSchema).max(MAX_REVIEW_ATTACHMENTS) });
const commonFields = { artboardId: idSchema, operationId: idSchema, intent: approvalIntentSchema, targetLabel: z.string().max(400).optional(),
  draft: draftSchema.optional(), advanceTo: idSchema.optional() };
const saving = { ...commonFields, phase: z.literal('saving'), observedRenderId: idSchema.optional() };
const handoffSchema = z.union([
  z.strictObject({ ...saving, ...legacyOperation }),
  z.strictObject({ ...saving, ...workflowOperation }),
  z.strictObject({ ...commonFields, phase: z.literal('materializing'), request: externalApprovalCommentRequestSchema }),
  z.strictObject({ ...commonFields, phase: z.literal('prepared'), comment: approvalCommentResultSchema }),
  z.strictObject({ ...commonFields, phase: z.literal('discussion'), comment: approvalCommentResultSchema }),
  z.strictObject({ ...commonFields, phase: z.literal('superseded') }),
]);
export type ApprovalHandoff = z.infer<typeof handoffSchema>;
export type PendingApprovalHandoff = Exclude<ApprovalHandoff, { phase: 'discussion' }>;
type DiscussionHandoff = Extract<ApprovalHandoff, { phase: 'discussion' }>;
export type ApprovalNoteDraft = { approvalVersion?: string; reviewSequence?: number; images: ReviewImage[]; targetLabel?: string };

function handoffDetails({ artboardId, operationId, intent, targetLabel, draft, advanceTo }: ApprovalHandoff) {
  return { artboardId, operationId, intent, targetLabel, draft, advanceTo };
}

const entries = new Map<string, ApprovalHandoff[]>();
const listeners = new Set<() => void>();
const tasks = new Map<string, Promise<DiscussionHandoff | undefined>>();
const empty: ApprovalHandoff[] = [];
const storageKey = (copy: string) => 'helpra-design:approval-delivery:' + copy;
const taskKey = (copy: string, operation: string) => JSON.stringify([copy, operation]);
const deliveryScope = (client: DesignClient, workingCopyId: string) => client.personalOwnerId
  ? JSON.stringify([client.personalOwnerId, workingCopyId]) : workingCopyId;
function notify() { for (const listener of listeners) listener(); }

function snapshot(copy: string) {
  const existing = entries.get(copy);
  if (existing) return existing;
  try {
    const saved = sessionStorage.getItem(storageKey(copy));
    if (saved) {
      const parsed = z.array(handoffSchema).safeParse(JSON.parse(saved));
      if (parsed.success) { entries.set(copy, parsed.data); return parsed.data; }
    }
  } catch { /* A browser can disable session storage. */ }
  return empty;
}

function persist(copy: string, op: string, next?: ApprovalHandoff) {
  const history = snapshot(copy);
  const previous = history.find(item => item.operationId === op);
  const before = history.filter(item => item.operationId !== op);
  const entry = next && previous && !previous.advanceTo ? { ...next, advanceTo: undefined } : next;
  const updated = entry ? [entry, ...before] : before;
  let settled = 0;
  writeHistory(copy, updated.filter(item => item.phase !== 'discussion' || settled++ < 40));
}

function writeHistory(copy: string, items: ApprovalHandoff[]) {
  entries.set(copy, items);
  try { sessionStorage.setItem(storageKey(copy), JSON.stringify(items)); }
  catch { /* The current tab keeps its in-memory intent. */ }
  notify();
}

function recordSupersession(scope: string, item: ApprovalHandoff, error: unknown) {
  if (!(error instanceof ApiError) || error.status !== 409 || error.code !== 'review_conflict') return;
  const proof = z.object({ supersededApprovalOperationId: idSchema }).safeParse(error.details);
  if (proof.success && proof.data.supersededApprovalOperationId === item.operationId) {
    persist(scope, item.operationId, { ...handoffDetails(item), phase: 'superseded', advanceTo: undefined });
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

async function saveApproval(client: DesignClient, request: SavedOperation, receipt: boolean) {
  if ('workflowOperation' in request) {
    const operation = request.workflowOperation;
    const workflow = await client.operation('design_set_artboard_workflow', operation, workflowReviewSchema);
    return { result: { workingCopyId: operation.workingCopyId, reviewSequence: workflow.reviewSequence,
      updated: workflow.items, reviewRevision: workflow.reviewRevision }, workflow };
  }
  const result = await client.operation('design_set_artboard_approval', request.approvalOperation,
    receipt ? approvalReceiptSchema : approvalMutationSchema);
  const savedReceipt = approvalReceiptSchema.safeParse(result).data;
  return { result: { ...result, reviewRevision: savedReceipt?.savedApprovalReviewRevision ?? savedReceipt?.reviewRevision }, workflow: undefined };
}

export function pendingApprovalFor(items: readonly ApprovalHandoff[], artboardId: string): PendingApprovalHandoff | undefined {
  return items.find((item): item is PendingApprovalHandoff => item.artboardId === artboardId && item.phase !== 'discussion');
}

export async function saveDeliveryNote(client: DesignClient, operation: SavedOperation, intent?: ApprovalNoteIntent,
  observedRenderId?: string, options?: { draft?: ApprovalNoteDraft; advanceTo?: string }) {
  const input = 'workflowOperation' in operation ? operation.workflowOperation : operation.approvalOperation;
  const artboardId = 'workflowOperation' in operation ? operation.workflowOperation.artboardIds[0] : operation.approvalOperation.artboardId;
  const { workingCopyId, operationId } = input;
  const scope = deliveryScope(client, workingCopyId);
  if (artboardId && (intent || input.note !== undefined || input.attachmentIds !== undefined) &&
    pendingApprovalFor(snapshot(scope), artboardId)) {
    throw new ApiError('approval_delivery_pending', 'Resume the saved approval operation before submitting a new one');
  }
  if (!intent || !artboardId || !operationId) return { ...await saveApproval(client, operation, false), handoff: undefined };
  const draft = options?.draft && { text: input.note ?? '', images: options.draft.images };
  const saved = { artboardId, operationId, intent, targetLabel: options?.draft?.targetLabel?.slice(0, 400), draft, advanceTo: options?.advanceTo,
    phase: 'saving' as const, ...operation, observedRenderId };
  persist(scope, saved.operationId, saved);
  return saveRecordedApproval(client, scope, saved, true);
}

async function saveRecordedApproval(client: DesignClient, scope: string, saved: Extract<ApprovalHandoff, { phase: 'saving' }>, initial = false) {
  const { operationId, observedRenderId } = saved;
  const request = 'workflowOperation' in saved ? { workflowOperation: saved.workflowOperation } : { approvalOperation: saved.approvalOperation };
  let result: Awaited<ReturnType<typeof saveApproval>>;
  try { result = await saveApproval(client, request, true); }
  catch (error) {
    if (initial && error instanceof ApiError && error.status && error.status >= 400 && error.status < 500 &&
      error.code !== 'invalid_response' && error.status !== 408) persist(scope, operationId);
    else if (!initial) recordSupersession(scope, saved, error);
    throw error;
  }
  const commentRequest = externalApprovalCommentRequestSchema.parse({
    ...request, expectedReviewRevision: result.result.reviewRevision, observedRenderId,
  });
  const handoff = { ...handoffDetails(saved), phase: 'materializing' as const, request: commentRequest };
  persist(scope, operationId, handoff);
  return { ...result, handoff };
}

async function materialize(client: DesignClient, copy: string, scope: string, item: Extract<ApprovalHandoff, { phase: 'materializing' }>) {
  const { artboardId, operationId, request } = item;
  const path = '/api/working-copies/' + encodeURIComponent(copy) + '/artboards/' + encodeURIComponent(artboardId) + '/approval-comment';
  let comment: z.infer<typeof approvalCommentResultSchema>;
  try {
    comment = await client.requestJson(path, { method: 'POST', body: request }, approvalCommentResultSchema);
  } catch (error) {
    recordSupersession(scope, item, error);
    throw error;
  }
  if (comment.sourceApprovalOperationId !== operationId) throw new ApiError('invalid_response', 'Approval discussion receipt does not match');
  const prepared = { ...handoffDetails(item), phase: 'prepared' as const, comment };
  persist(scope, operationId, prepared);
  return prepared;
}

async function deliver(client: DesignClient, copy: string, scope: string, item: Extract<ApprovalHandoff, { phase: 'prepared' }>) {
  const { operationId, intent, comment } = item;
  const { threadId, messageId } = comment;
  if ('poolCanvasId' in intent) {
    const store = commentPoolStore(client.personalOwnerId, copy, intent.poolCanvasId);
    const queued = (key: string) => store.snapshot().sentIds?.includes(key) === true;
    const added = await store.addItems([threadId], queued, AbortSignal.timeout(commentSaveTimeoutMs));
    if (!added && !queued(threadId) && !store.snapshot().ids.includes(threadId)) throw new Error('Approval discussion could not be added to the pool');
  } else {
    // Recover an existing agent receipt before offering an explicit resend.
    await dispatchSaved(client, copy, threadId, messageId, intent.version, intent);
  }
  const settled = { ...item, phase: 'discussion' as const };
  persist(scope, operationId, settled);
  return settled;
}

export async function resumeApprovalDelivery(client: DesignClient, copy: string, item: ApprovalHandoff) {
  const scope = deliveryScope(client, copy);
  const key = taskKey(scope, item.operationId);
  const previous = tasks.get(key);
  if (previous) return previous;
  const task = (async () => {
    let pending = snapshot(scope).find(record => record.operationId === item.operationId);
    if (pending?.phase === 'saving') pending = (await saveRecordedApproval(client, scope, pending)).handoff;
    if (pending?.phase === 'materializing') pending = await materialize(client, copy, scope, pending);
    if (pending?.phase === 'prepared') return deliver(client, copy, scope, pending);
    return pending?.phase === 'discussion' ? pending : undefined;
  })();
  tasks.set(key, task);
  notify();
  try { return await task; }
  finally { if (tasks.get(key) === task) { tasks.delete(key); notify(); } }
}

export function dismissSupersededApproval(client: DesignClient, copy: string, operationId: string): boolean {
  const scope = deliveryScope(client, copy);
  if (tasks.has(taskKey(scope, operationId)) ||
    !snapshot(scope).some(item => item.operationId === operationId && item.phase === 'superseded')) return false;
  persist(scope, operationId);
  return true;
}

export function cancelApprovalAdvance(client: DesignClient, copy: string, artboardId: string) {
  const scope = deliveryScope(client, copy);
  const history = snapshot(scope);
  const cancel = (item: ApprovalHandoff) => item.artboardId === artboardId && item.advanceTo;
  if (history.some(cancel)) writeHistory(scope, history.map(item => cancel(item) ? { ...item, advanceTo: undefined } : item));
}

export function takeApprovalAdvance(client: DesignClient, copy: string, artboardId: string, operationId: string): string | undefined {
  const scope = deliveryScope(client, copy);
  const item = snapshot(scope).find(item => item.operationId === operationId && item.artboardId === artboardId);
  if (item?.phase !== 'discussion' || !item.advanceTo) return undefined;
  persist(scope, operationId, { ...item, advanceTo: undefined });
  return item.advanceTo;
}

export function recoveryDraft(item: PendingApprovalHandoff | undefined) {
  if (!item) return undefined;
  if (item.draft) return item.draft;
  const owner = item.phase === 'saving' ? item : item.phase === 'materializing' ? item.request : undefined;
  const input = owner && ('workflowOperation' in owner ? owner.workflowOperation : owner.approvalOperation);
  return input && { text: input.note ?? ('comment' in input ? input.comment ?? '' : ''), images: undefined };
}

export function useApprovalDelivery(client?: DesignClient, workingCopyId?: string) {
  return useSyncExternalStore(subscribe, () => client && workingCopyId ? snapshot(deliveryScope(client, workingCopyId)) : empty, () => empty);
}

export function useApprovalDeliveryActive(client: DesignClient, workingCopyId: string, operationId: string): boolean {
  return useSyncExternalStore(subscribe, () => tasks.has(taskKey(deliveryScope(client, workingCopyId), operationId)), () => false);
}
