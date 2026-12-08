import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import { DesignError, hashSchema } from '../contracts/common.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import type { ApplyChangesResult } from '../contracts/project.js';

export const sourceEvidenceSchema = z.strictObject({ intentId: z.uuid(), manifestHash: hashSchema });
type SourceEvidence = z.infer<typeof sourceEvidenceSchema>;

interface SourceReceiptContext {
  operationId: string;
  baseRevision: string;
  legacyPayload?: boolean;
  beforeWrite?(before: SnapshotReader, after: SnapshotReader, changed: ReadonlySet<string>): Promise<void>;
  seal(root: string, result: ApplyChangesResult): Promise<SourceEvidence>;
}

const context = new AsyncLocalStorage<SourceReceiptContext>();
export const sourceReceiptContext = () => context.getStore();
export function captureSourceReceipt<T>(scope: SourceReceiptContext, run: () => Promise<T>): Promise<T> {
  return context.run(scope, run);
}

export async function sealSourceReceipt(root: string, operationId: string, result: ApplyChangesResult): Promise<SourceEvidence | undefined> {
  const current = sourceReceiptContext();
  if (!current) return;
  if (operationId !== current.operationId || result.previousRevision !== current.baseRevision) {
    throw new DesignError('operation_conflict', 'The source transaction differs from the prepared operation.');
  }
  return current.seal(root, result);
}
