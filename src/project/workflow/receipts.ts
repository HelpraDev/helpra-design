import type { DatabaseSync } from 'node:sqlite';
import type { z } from 'zod';
import { DesignError } from '../../contracts/common.js';
import { eventHead } from './events.js';
import type { WorkflowActor, WorkflowScope } from './records.js';

export interface MutationContext extends WorkflowScope {
  actor: WorkflowActor;
  operationId: string;
  operation: string;
  fingerprint: string;
  now: number;
  contentRevision: string;
}

const principalKey = (actor: WorkflowActor) => actor.actorId ?? actor.actorKind;

export function operationReceipt<T>(db: DatabaseSync, context: MutationContext, schema: z.ZodType<T>,
  options?: { compatibleFingerprint?: string; ignoreConflict?: boolean }): T | undefined {
  const receipt = db.prepare(`SELECT operation, fingerprint, response_json AS response FROM operation_receipts
    WHERE project_key = ? AND principal_key = ? AND operation_id = ?`).get(context.projectKey, principalKey(context.actor), context.operationId);
  if (!receipt) return;
  const fingerprints = options?.compatibleFingerprint ? [context.fingerprint, options.compatibleFingerprint] : [context.fingerprint];
  if (receipt.operation !== context.operation || !fingerprints.some(value => value === receipt.fingerprint)) {
    if (options?.ignoreConflict) return;
    throw new DesignError('operation_conflict', 'Operation ID was already used with different inputs.');
  }
  return schema.parse(JSON.parse(String(receipt.response)));
}

export function recordReceipt<T>(db: DatabaseSync, context: MutationContext, result: T): T {
  db.prepare(`INSERT INTO operation_receipts (project_key, principal_key, operation_id, operation, fingerprint, committed_seq, response_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(context.projectKey, principalKey(context.actor), context.operationId,
    context.operation, context.fingerprint, eventHead(db, context.projectKey), JSON.stringify(result));
  return result;
}

export function checkRevision(expected: string, current: string) {
  if (expected !== current) throw new DesignError('source_conflict', 'Source changed.', { currentRevision: current });
}
