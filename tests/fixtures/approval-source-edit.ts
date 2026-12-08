import { randomUUID } from 'node:crypto';
import type { OperationInput } from '../../src/contracts/operations.js';
import { legacyApprovalPath, readApprovalState } from '../../src/project/approval-state.js';
import { atomicProjectWrite, hashBytes, jsonText } from '../../src/project/paths.js';

export function renameApprovalNeighbor(workingCopyId: string, expectedRevision: string, name: string): OperationInput<'design_mutate_topology'> {
  return { workingCopyId, expectedRevision, operationId: 'rename-' + randomUUID(),
    entity: 'artboard', kind: 'rename', id: 'artboard-app-empty', value: { name } };
}

export async function fillApprovalReceiptWindow(root: string) {
  const state = await readApprovalState(root);
  const receipts = Object.fromEntries(Array.from({ length: 1000 }, (_, index) => {
    const sequence = state.sequence + index + 1;
    const id = 'fixture-retained-' + sequence;
    return [id, { fingerprint: hashBytes(id), sequence }];
  }));
  await atomicProjectWrite(root, legacyApprovalPath, jsonText({ ...state, sequence: state.sequence + 1000, receipts }), true);
}
