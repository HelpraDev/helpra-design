import { DesignError } from '../../../contracts/common.js';
import { operationSchemas, type OperationName } from '../../../contracts/operations.js';
import type { TopologyResult } from '../../../project/topology.js';
import type { ExternalInput } from '../operation-target.js';
import { unavailableTarget } from '../policy.js';
import type { ProjectTarget } from '../project-protocol.js';
import type { Subject } from '../subjects.js';
import { unchangedSource, type ExternalWorkflow } from './service.js';

export const workflowOperations = [
  'design_list_workflow_statuses', 'design_get_artboard_workflow', 'design_set_artboard_workflow',
  'design_manage_workflow_statuses', 'design_list_project_events', 'design_list_trash', 'design_restore_entity',
  'design_set_artboard_approval', 'design_delete_artboard', 'design_restore_artboard',
] as const satisfies readonly OperationName[];
type WorkflowOperation = (typeof workflowOperations)[number];
export function isWorkflowOperation(action: OperationName): action is WorkflowOperation {
  return workflowOperations.some(name => name === action);
}

export async function runWorkflowOperation(workflow: ExternalWorkflow, action: WorkflowOperation, input: ExternalInput,
  subject: Subject, target?: ProjectTarget): Promise<unknown> {
  if (!target) throw unavailableTarget();
  switch (action) {
    case 'design_list_workflow_statuses': return workflow.list(target, operationSchemas[action].parse(input).includeUsage);
    case 'design_get_artboard_workflow': return workflow.get(operationSchemas[action].parse(input), target, subject);
    case 'design_set_artboard_workflow': return workflow.set(operationSchemas[action].parse(input), target, subject);
    case 'design_set_artboard_approval': return workflow.setLegacy(operationSchemas[action].parse(input), target, subject);
    case 'design_manage_workflow_statuses': return workflow.manage(operationSchemas[action].parse(input), target, subject);
    case 'design_list_project_events': return workflow.events(operationSchemas[action].parse(input), target, subject);
    case 'design_list_trash': return workflow.trash(operationSchemas[action].parse(input), target, subject);
    case 'design_delete_artboard': {
      const request = operationSchemas[action].parse(input);
      const result = await workflow.delete(target, subject, action, request,
        [{ entityKind: 'artboard', entityId: request.artboardId }], { legacyArtboard: true });
      return { ...unchangedSource(target.workingCopyId, result.contentRevision), artboardPatch: result.artboardPatch };
    }
    case 'design_restore_artboard': {
      const request = operationSchemas[action].parse(input);
      const lookup = request.group ? { groupDeletionOperationId: request.deletionOperationId } : { deletionOperationId: request.deletionOperationId };
      const result = await workflow.restore(target, subject, action, request, lookup);
      return { ...unchangedSource(target.workingCopyId, result.contentRevision), artboardPatch: result.artboardPatch };
    }
    case 'design_restore_entity': {
      const request = operationSchemas[action].parse(input);
      const { contentRevision, visibilityVersion, entries } = await workflow.restore(target, subject, action, request, { trashId: request.trashId });
      return { contentRevision, visibilityVersion, restored: entries };
    }
  }
}

export async function topologyDeletion(workflow: ExternalWorkflow, action: 'design_mutate_topology' | 'design_batch_topology',
  input: ExternalInput, subject: Subject, target: ProjectTarget): Promise<TopologyResult | undefined> {
  const request = action === 'design_batch_topology' ? operationSchemas[action].parse(input)
    : { ...operationSchemas[action].parse(input), steps: [operationSchemas[action].parse(input)] };
  const steps = request.steps.filter(step => step.kind === 'delete');
  if (!steps.length) return;
  if (steps.length !== request.steps.length) throw splitLifecycle();
  const targets = steps.map(step => {
    if (!step.id || step.id.startsWith('$prev') || step.parentId || step.value || 'themes' in step && step.themes || 'gap' in step && step.gap !== undefined) {
      throw new DesignError('invalid_input', 'Deletion steps require existing entity IDs.');
    }
    return { entityId: step.id, entityKind: step.entity };
  });
  const result = await workflow.delete(target, subject, action, request, targets);
  return { ...unchangedSource(target.workingCopyId, result.contentRevision), steps: targets.map(row => [{ id: row.entityId, entity: row.entityKind }]) };
}

export const splitLifecycle = () => new DesignError('split_source_and_lifecycle', 'Submit source edits and lifecycle edits as separate operations.');
