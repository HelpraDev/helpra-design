import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import { DesignError, hashSchema, idSchema } from '../../contracts/common.js';
import type { ApplyChangesResult } from '../../contracts/project.js';
import { workflowVersionSchema } from '../../contracts/workflow.js';
import { readSnapshot } from '../revisions.js';
import { createSnapshotReader } from '../snapshot-reader.js';
import { readSnapshotTopology } from '../snapshot-topology.js';
import { sourceReceiptContext } from '../source-receipt-context.js';
import { hasLocalWorkflow, localContext, readExistingLocalWorkflow, withLocalWorkflow } from './local-store.js';
import { operationReceipt } from './receipts.js';
import { workflowActorSchema } from './records.js';
import { readVersions } from './state.js';
import { descriptors } from './topology.js';
import { deleteEntities, findDeleted, restoreEntities, trashMutationSchema } from './trash.js';

const identity = { actor: workflowActorSchema, fingerprint: hashSchema, operationId: idSchema };
export const localLifecycleSchema = z.discriminatedUnion('operation', [
  z.strictObject({ ...identity, operation: z.enum(['design_delete_artboard', 'design_mutate_topology', 'design_batch_topology']) }),
  z.strictObject({ ...identity, operation: z.literal('design_restore_artboard'), deletionOperationId: idSchema }),
  z.strictObject({ ...identity, operation: z.literal('design_restore_artboard_group'), groupDeletionOperationId: idSchema }),
  z.strictObject({ ...identity, operation: z.literal('design_restore_entity'), trashId: idSchema,
    expectedVersion: workflowVersionSchema, expectedVisibilityVersion: workflowVersionSchema }),
]);
export type LocalLifecycleIntent = z.infer<typeof localLifecycleSchema>;
const intent = new AsyncLocalStorage<LocalLifecycleIntent>();
export const localLifecycleIntent = () => intent.getStore();
export function withLocalLifecycle<T>(scope: LocalLifecycleIntent, run: () => Promise<T>) {
  return intent.run(scope, run);
}

async function savedTopology(root: string, revision: string) {
  const reader = createSnapshotReader(root, await readSnapshot(root, revision));
  const snapshot = await readSnapshotTopology(reader);
  return { entities: descriptors(reader, snapshot), topology: snapshot.topology };
}

/** Check the SQLite receipt while holding the same source lease that protects finalization. */
export async function assertLocalLifecycle(root: string, operationId: string, contentRevision: string) {
  const scope = localLifecycleIntent();
  if (!scope) return;
  if (scope.operationId !== operationId || sourceReceiptContext()) {
    throw new DesignError('operation_conflict', 'Source and lifecycle identities differ.');
  }
  const ctx = localContext({ contentRevision }, scope.actor, scope.operation, operationId, scope.fingerprint);
  await readExistingLocalWorkflow(root, (db, key) => {
    if (operationReceipt(db, ctx, trashMutationSchema)) {
      throw new DesignError('operation_conflict', 'A workflow receipt already exists for this source operation.');
    }
    if (scope.operation !== 'design_restore_entity') return;
    const row = findDeleted(db, key, { trashId: scope.trashId });
    if (row.restoredEventId || row.version !== scope.expectedVersion ||
        readVersions(db, key).visibilityVersion !== scope.expectedVisibilityVersion) {
      throw new DesignError('visibility_conflict', 'The selected local trash item changed.');
    }
  });
}

/** Runs under the source writer lease both after saving a receipt and during recovery. */
export async function finishLocalLifecycle(root: string, scope: LocalLifecycleIntent, result: ApplyChangesResult) {
  const { operation, operationId, actor, fingerprint } = scope;
  if (result.previousRevision === result.contentRevision) return;
  if (operation === 'design_restore_artboard' && !await hasLocalWorkflow(root)) return;
  const after = await savedTopology(root, result.afterSnapshot);
  const source = { root, topology: after.topology, contentRevision: result.previousRevision };
  const ctx = localContext(source, actor, operation, operationId, fingerprint);
  const revisions = { expectedRevision: result.previousRevision, resultRevision: result.contentRevision };
  if (operation === 'design_restore_artboard' || operation === 'design_restore_entity' || operation === 'design_restore_artboard_group') {
    const lookup = operation === 'design_restore_artboard' ? { deletionOperationId: scope.deletionOperationId }
      : operation === 'design_restore_artboard_group' ? { groupDeletionOperationId: scope.groupDeletionOperationId } : { trashId: scope.trashId };
    await withLocalWorkflow(source, true, (db, key) => {
      if (operation === 'design_restore_artboard') {
        try { findDeleted(db, key, { deletionOperationId: scope.deletionOperationId }); }
        catch (error) { if (error instanceof DesignError && error.code === 'missing_reference') return; throw error; }
      }
      restoreEntities(db, ctx, { ...revisions, lookup, descriptors: after.entities,
        expectedVersion: operation === 'design_restore_entity' ? scope.expectedVersion : undefined,
        expectedVisibilityVersion: operation === 'design_restore_entity' ? scope.expectedVisibilityVersion : undefined });
    });
    return;
  }
  const before = await savedTopology(root, result.beforeSnapshot);
  const remaining = new Set(after.entities.map(row => row.entityId));
  const targets = before.entities.filter(row => !remaining.has(row.entityId)).map(({ entityId, entityKind }) => ({ entityId, entityKind }));
  if (!targets.length) return;
  await withLocalWorkflow({ ...source, topology: before.topology }, true, db =>
    deleteEntities(db, ctx, { ...revisions, targets, descriptors: before.entities, sourceAlreadyApplied: true }));
}
