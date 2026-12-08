import { expect, it, vi } from 'vitest';
import { DesignClient } from '../../src/ui/api.js';
import { ApiError } from '../../src/ui/ApiError.js';
import { createApprovalErrorScope } from '../../src/ui/approvals/approvalErrorScope.js';
import { cancelApprovalAdvance, dismissSupersededApproval, recoveryDraft, resumeApprovalDelivery, saveDeliveryNote,
  takeApprovalAdvance, type ApprovalHandoff } from '../../src/ui/approvals/useApprovalDelivery.js';
import { rebaseRevisionImages, savedRevisionImages } from '../../src/ui/approvals/useRevisionAttachments.js';
import { approvalDeliveryConfirmed } from '../../src/ui/approvals/ApprovalAgentDelivery.js';
import { commentPoolStore } from '../../src/ui/commentPoolState.js';
import type { ReviewImage } from '../../src/contracts/review-image.js';
import type { SetArtboardApprovalInput } from '../../src/contracts/artboard-approval.js';

const revision = 'sha256:' + 'a'.repeat(64);
const agent = { version: 1, destination: { ideId: 'fixture-agent', targetRef: 'fixture-thread' } } as const;
function fixture(workingCopyId: string) {
  const client = new DesignClient('test', 'http://127.0.0.1:4444');
  const approvalOperation: SetArtboardApprovalInput = {
    workingCopyId, artboardId: 'artboard', operationId: 'revision-attempt',
    expectedRevision: revision, status: 'needs_rework', note: 'Adjust spacing',
  };
  const response = {
    workingCopyId, previousRevision: revision, contentRevision: revision, reviewSequence: 1,
    reviewRevision: revision, updated: [],
    counts: { pending_approval: 0, in_progress: 0, approved: 0, needs_rework: 1, total: 1 },
  };
  const comment = { threadId: 'thread', messageId: 'message', threadVersion: 1, sourceApprovalOperationId: 'revision-attempt' };
  return { client, approvalOperation, response, comment };
}

it('requires an explicit retry after the saved agent operation loses its response', async () => {
  const { client, approvalOperation } = fixture('copy-lost-save');
  const save = vi.spyOn(client, 'operation').mockRejectedValueOnce(new ApiError('service_unavailable', 'Lost response'));
  await expect(saveDeliveryNote(client, { approvalOperation }, agent)).rejects.toThrow('Lost response');
  const next = { ...approvalOperation, operationId: 'different-mode' };
  await expect(saveDeliveryNote(client, { approvalOperation: next }, { poolCanvasId: 'canvas' }))
    .rejects.toMatchObject({ code: 'approval_delivery_pending' });
  await expect(saveDeliveryNote(client, { approvalOperation: next })).rejects.toMatchObject({ code: 'approval_delivery_pending' });
  expect(save).toHaveBeenCalledTimes(1);
});

it('retains the prepared discussion if enqueuing fails and resumes by its thread ID', async () => {
  const copy = 'copy-pool-retry';
  const { client, approvalOperation, response, comment } = fixture(copy);
  const save = vi.spyOn(client, 'operation').mockResolvedValue(response);
  const materialize = vi.spyOn(client, 'requestJson').mockResolvedValue(comment);
  const add = vi.spyOn(commentPoolStore(undefined, copy, 'canvas'), 'addItems').mockRejectedValueOnce(new Error('Blocked'));
  const { handoff } = await saveDeliveryNote(client, { approvalOperation }, { poolCanvasId: 'canvas' }, undefined, { advanceTo: 'next-artboard' });
  if (!handoff) throw new Error('Missing approval handoff');
  await expect(resumeApprovalDelivery(client, copy, handoff)).rejects.toThrow('Blocked');
  await resumeApprovalDelivery(client, copy, handoff);
  expect(takeApprovalAdvance(client, copy, 'other-artboard', handoff.operationId)).toBeUndefined();
  expect(takeApprovalAdvance(client, copy, handoff.artboardId, handoff.operationId)).toBe('next-artboard');
  expect(takeApprovalAdvance(client, copy, handoff.artboardId, handoff.operationId)).toBeUndefined();
  expect(add.mock.calls.map(([ids]) => ids)).toEqual([[comment.threadId], [comment.threadId]]);
  expect(save).toHaveBeenCalledTimes(1);
  expect(materialize).toHaveBeenCalledTimes(1);
});

it('keeps saving recovery retryable until a conflict proves the exact original write never committed', async () => {
  const copy = 'copy-unsaved-superseded';
  const { client, approvalOperation } = fixture(copy);
  const trigger: ApprovalHandoff = { artboardId: 'artboard', operationId: 'revision-attempt', phase: 'saving',
    intent: agent, approvalOperation };
  const save = vi.spyOn(client, 'operation')
    .mockRejectedValueOnce(new ApiError('service_unavailable', 'Not written', undefined, 503))
    .mockRejectedValueOnce(new ApiError('review_conflict', 'Unverified', undefined, 409))
    .mockRejectedValueOnce(new ApiError('review_conflict', 'Other attempt', { supersededApprovalOperationId: 'other' }, 409))
    .mockRejectedValueOnce(new ApiError('review_conflict', 'Superseded', { supersededApprovalOperationId: trigger.operationId }, 409));
  const materialize = vi.spyOn(client, 'requestJson');
  await expect(saveDeliveryNote(client, { approvalOperation }, agent)).rejects.toThrow('Not written');
  for (const message of ['Unverified', 'Other attempt']) {
    await expect(resumeApprovalDelivery(client, copy, trigger)).rejects.toThrow(message);
    expect(dismissSupersededApproval(client, copy, trigger.operationId)).toBe(false);
  }
  await expect(resumeApprovalDelivery(client, copy, trigger)).rejects.toThrow('Superseded');
  expect(dismissSupersededApproval(client, copy, trigger.operationId)).toBe(true);
  expect(materialize).not.toHaveBeenCalled();
  expect(save.mock.calls.map(([, input]) => input)).toEqual(Array(4).fill(approvalOperation));
});

it('does not resurrect an advance cancelled while a saved operation is being materialized', async () => {
  const copy = 'copy-abandoned-advance';
  const { client, approvalOperation, response, comment } = fixture(copy);
  vi.spyOn(client, 'operation').mockResolvedValue(response);
  vi.spyOn(client, 'requestJson').mockImplementationOnce(async () => {
    cancelApprovalAdvance(client, copy, 'artboard');
    return comment;
  })
    .mockResolvedValueOnce({ dispatch: { status: 'delivered' } });
  const { handoff } = await saveDeliveryNote(client, { approvalOperation }, agent, undefined, { advanceTo: 'next-artboard' });
  if (!handoff) throw new Error('Missing approval handoff');
  await expect(resumeApprovalDelivery(client, copy, handoff)).resolves.toMatchObject({ phase: 'discussion' });
  expect(takeApprovalAdvance(client, copy, handoff.artboardId, handoff.operationId)).toBeUndefined();
});

it('retains the prepared discussion after an interrupted request to the agent', async () => {
  const copy = 'copy-agent-retry';
  const { client, approvalOperation, response, comment } = fixture(copy);
  vi.spyOn(client, 'operation').mockResolvedValue(response);
  const request = vi.spyOn(client, 'requestJson').mockResolvedValueOnce(comment)
    .mockRejectedValueOnce(new ApiError('service_unavailable', 'Interrupted'))
    .mockResolvedValueOnce({ dispatch: { status: 'delivered' } });
  const { handoff } = await saveDeliveryNote(client, { approvalOperation }, agent);
  if (!handoff) throw new Error('Missing approval handoff');
  await expect(resumeApprovalDelivery(client, copy, handoff)).rejects.toThrow('Interrupted');
  await resumeApprovalDelivery(client, copy, handoff);
  expect(request.mock.calls.map(([path]) => path)).toEqual([
    '/api/working-copies/copy-agent-retry/artboards/artboard/approval-comment',
    '/api/comments/thread/dispatch-agent',
    '/api/comments/thread/dispatch-agent',
  ]);
  expect(request.mock.calls[2]?.[1]?.body).toEqual(request.mock.calls[1]?.[1]?.body);
});

it('retains the exact saved image set for editing and detects an incomplete response', () => {
  const image = (character: string): ReviewImage => {
    const id = 'att_' + character.repeat(64);
    return { id, attachmentId: id, sha256: character.repeat(64), fileName: character + '.png',
      mimeType: 'image/png', byteLength: 68, url: '/api/resources/' + id, resourceUri: id };
  };
  const original = image('a');
  const other = image('b');
  expect(savedRevisionImages([original.id, other.id], [other, original])).toEqual([original, other]);
  expect(savedRevisionImages([original.id, other.id], [original])).toBeUndefined();
  expect(rebaseRevisionImages([original, other], [original.id], [original])).toEqual([original, other]);
  expect(rebaseRevisionImages([original, other], [original.id], [])).toEqual([other]);
  expect(rebaseRevisionImages([other], [original.id], [original, image('c')])).toEqual([other, image('c')]);
});

it('clears an attempt only after the server identifies that exact unsent operation as superseded', async () => {
  const copy = 'copy-superseded';
  const { client, approvalOperation, response } = fixture(copy);
  vi.spyOn(client, 'operation').mockResolvedValue(response);
  const request = vi.spyOn(client, 'requestJson')
    .mockRejectedValueOnce(new ApiError('review_conflict', 'Unverified', undefined, 409))
    .mockRejectedValueOnce(new ApiError('review_conflict', 'Superseded', { supersededApprovalOperationId: approvalOperation.operationId }, 409));
  const { handoff } = await saveDeliveryNote(client, { approvalOperation }, agent, undefined, {
    draft: { images: [], targetLabel: 'Fixture thread' },
  });
  if (!handoff) throw new Error('Missing approval handoff');
  expect(recoveryDraft(handoff)).toEqual({ text: approvalOperation.note, images: [] });
  await expect(resumeApprovalDelivery(client, copy, handoff)).rejects.toThrow('Unverified');
  expect(dismissSupersededApproval(client, copy, handoff.operationId)).toBe(false);
  await expect(resumeApprovalDelivery(client, copy, handoff)).rejects.toThrow('Superseded');
  expect(await resumeApprovalDelivery(client, copy, handoff)).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(2);
  expect(dismissSupersededApproval(client, copy, handoff.operationId)).toBe(true);
  await expect(saveDeliveryNote(client, { approvalOperation: { ...approvalOperation, operationId: 'new-revision' } }))
    .resolves.toMatchObject({ result: response });
});

it('requires a successful server delivery receipt to complete an agent handoff', () => {
  const receipt = { dispatchId: 'dsp_' + 'a'.repeat(32), targetId: 't3code', targetName: 'T3 Code', updatedAt: '2026-01-01T00:00:00Z' };
  expect(approvalDeliveryConfirmed()).toBe(false);
  expect(approvalDeliveryConfirmed({ ...receipt, status: 'queued' })).toBe(false);
  expect(approvalDeliveryConfirmed({ ...receipt, status: 'failed', errorCode: 'delivery_failed' })).toBe(false);
  expect(approvalDeliveryConfirmed({ ...receipt, status: 'delivered' })).toBe(true);
});

it('accepts errors only from the current artboard attempt, even after reopening the same draft', () => {
  const scope = createApprovalErrorScope();
  const first = scope.begin('artboard-a');
  expect(scope.accepts(first)).toBe(true);
  scope.clear();
  expect(scope.accepts(first)).toBe(false);
  const second = scope.begin('artboard-b');
  const reopened = scope.begin('artboard-a');
  expect(scope.accepts(first)).toBe(false);
  expect(scope.accepts(second)).toBe(false);
  expect(scope.accepts(reopened)).toBe(true);
});
