import { originalUnavailable } from '../review/original-captures.js';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { DesignError, type Diagnostic } from '../contracts/common.js';
import type { CommentEvidenceResult, OperationInput, SourceEvidenceDiff } from '../contracts/operations.js';
import type { WorkspaceService } from '../contracts/project.js';
import type { ReviewService } from '../contracts/review.js';
import type { DesignService } from '../system/index.js';
import { SNAPSHOT_LEASE_MS } from '../project/snapshot-retention.js';
import { withSnapshotReadScope } from '../project/snapshot-read-scope.js';

const cursorSchema = z.strictObject({ workingCopyId: z.string(), threadId: z.string(), threadVersion: z.number().int(), offset: z.number().int().nonnegative(), selectionHash: z.string(), expiresAt: z.number().int().positive().optional() });
const TEXT_LIMIT = 256 * 1024;
const selectionHash = (paths: string[] | undefined): string => createHash('sha256').update(JSON.stringify(paths === undefined ? null : [...new Set(paths)].sort())).digest('hex');

function start(input: OperationInput<'design_get_comment_evidence'>, threadVersion: number): number {
  if (!input.cursor) return 0;
  let cursor: z.infer<typeof cursorSchema>;
  try { cursor = cursorSchema.parse(JSON.parse(Buffer.from(input.cursor, 'base64url').toString())); }
  catch { throw new DesignError('invalid_input', 'Invalid comment evidence cursor.'); }
  if (cursor.workingCopyId !== input.workingCopyId) throw new DesignError('invalid_input', 'Evidence cursor belongs to another working copy.');
  if (cursor.threadId !== input.threadId || cursor.threadVersion !== threadVersion) throw new DesignError('thread_conflict', 'Discussion changed since the previous evidence page.');
  if (cursor.selectionHash !== selectionHash(input.paths)) throw new DesignError('invalid_input', 'Evidence cursor belongs to a different path selection.');
  if (cursor.expiresAt && cursor.expiresAt <= Date.now()) throw new DesignError('snapshot_unavailable', 'Evidence cursor expired');
  return cursor.offset;
}

async function addContent(workspace: WorkspaceService, workingCopyId: string, from: string, to: string, diff: SourceEvidenceDiff, sizes: number[]): Promise<SourceEvidenceDiff> {
  if (sizes.some((size) => size > TEXT_LIMIT)) return { ...diff, contentUnavailable: 'too-large' };
  const [before, after] = await Promise.all([
    diff.beforeHash ? workspace.readSnapshotBytes(workingCopyId, diff.path, from) : undefined,
    diff.afterHash ? workspace.readSnapshotBytes(workingCopyId, diff.path, to) : undefined,
  ]);
  if ((before?.length ?? 0) > TEXT_LIMIT || (after?.length ?? 0) > TEXT_LIMIT) return { ...diff, contentUnavailable: 'too-large' };
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    if (before?.includes(0) || after?.includes(0)) return { ...diff, contentUnavailable: 'binary' };
    return { ...diff, ...(before ? { beforeContent: decoder.decode(before) } : {}), ...(after ? { afterContent: decoder.decode(after) } : {}) };
  } catch { return { ...diff, contentUnavailable: 'binary' }; }
}

export async function getCommentEvidence(workspace: WorkspaceService, design: DesignService, review: ReviewService, input: OperationInput<'design_get_comment_evidence'>): Promise<CommentEvidenceResult> {
  return withSnapshotReadScope(() => scopedCommentEvidence(workspace, design, review, input));
}

async function scopedCommentEvidence(workspace: WorkspaceService, design: DesignService, review: ReviewService, input: OperationInput<'design_get_comment_evidence'>): Promise<CommentEvidenceResult> {
  const thread = await review.getThread(input.workingCopyId, input.threadId);
  const warnings: Diagnostic[] = [];
  if (thread.originalCapturePending) {
    try { await review.ensureOriginal(input.workingCopyId, thread); }
    catch (error) {
      if (!originalUnavailable(error)) throw error;
      warnings.push({ code: 'original_capture_unavailable', severity: 'warning', message: 'Original replay is unavailable.' });
    }
  }
  const result: CommentEvidenceResult = { attachments: thread.messages.flatMap(message => message.attachments ?? []), projectId: thread.projectId, workingCopyId: input.workingCopyId, threadId: thread.id, threadVersion: thread.threadVersion, observedRevision: thread.observed.contentRevision, diffStatus: 'not-addressed', diff: [], total: 0, coverage: { complete: false, known: 0, unknown: 0, warnings }, warnings };
  const offset = start(input, thread.threadVersion);
  if (!thread.addressed) {
    warnings.push({ code: 'addressed_evidence_unavailable', message: 'This discussion has no current addressed receipt.', severity: 'warning' });
    return result;
  }
  const addressed = thread.addressed;
  result.addressedRevision = addressed.contentRevision;
  try {
    const validation = await design.getValidation(input.workingCopyId, addressed.validationId);
    if (validation.contentRevision !== addressed.contentRevision) throw new DesignError('validation_stale', 'Persisted validation does not match the addressed source revision.');
    result.validation = validation;
  } catch (error) {
    if (!(error instanceof DesignError) || !['missing_reference', 'validation_incomplete', 'validation_stale'].includes(error.code)) throw error;
    warnings.push({ code: error.code, message: error.message, severity: 'warning' });
  }
  try {
    const [before, after] = await Promise.all([
      workspace.getSnapshot(input.workingCopyId, thread.observed.contentRevision),
      workspace.getSnapshot(input.workingCopyId, addressed.contentRevision),
    ]);
    const oldFiles = new Map(before.files.map((file) => [file.path, file]));
    const newFiles = new Map(after.files.map((file) => [file.path, file]));
    const changes = [...new Set([...oldFiles.keys(), ...newFiles.keys()])].sort().filter((path) => oldFiles.get(path)?.hash !== newFiles.get(path)?.hash);
    if (input.paths?.some((path) => !changes.includes(path))) throw new DesignError('invalid_input', 'Select only changed source paths from this evidence diff.');
    const selected = input.paths ? changes.filter((path) => input.paths?.includes(path)) : changes;
    const limit = input.limit ?? 50;
    result.diff = await Promise.all(selected.slice(offset, offset + limit).map(async (path) => {
      const diff: SourceEvidenceDiff = { path, beforeHash: oldFiles.get(path)?.hash ?? null, afterHash: newFiles.get(path)?.hash ?? null };
      return input.paths ? addContent(workspace, input.workingCopyId, before.contentRevision, after.contentRevision, diff, [oldFiles.get(path)?.size ?? 0, newFiles.get(path)?.size ?? 0]) : diff;
    }));
    result.diffStatus = 'available'; result.total = selected.length;
    warnings.push(...before.coverage.warnings, ...after.coverage.warnings);
    result.coverage = { complete: before.coverage.complete && after.coverage.complete, known: changes.length, unknown: before.coverage.unknown + after.coverage.unknown, warnings };
    if (offset + limit < selected.length) {
      const expiresAt = Date.now() + SNAPSHOT_LEASE_MS;
      if (!workspace.leaseSnapshots || await workspace.leaseSnapshots(input.workingCopyId, [before.contentRevision, after.contentRevision], expiresAt)) {
        result.nextCursor = Buffer.from(JSON.stringify({ workingCopyId: input.workingCopyId, threadId: thread.id, threadVersion: thread.threadVersion, offset: offset + limit, selectionHash: selectionHash(input.paths), expiresAt })).toString('base64url');
      } else warnings.push({ code: 'checkpoint_unavailable', severity: 'warning', message: 'Could not protect the next evidence page.' });
    }
  } catch (error) {
    if (!(error instanceof DesignError) || error.code !== 'snapshot_unavailable') throw error;
    result.diffStatus = 'unavailable'; result.coverage.unknown = 1;
    warnings.push({ code: error.code, message: 'An immutable source snapshot needed for this discussion diff is unavailable.', severity: 'warning' });
  }
  if ((await review.getThread(input.workingCopyId, input.threadId)).threadVersion !== thread.threadVersion) throw new DesignError('thread_conflict', 'Discussion changed while reading its evidence.');
  return result;
}
