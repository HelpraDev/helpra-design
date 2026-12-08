import type { OperationName } from '../../../contracts/operations.js';
import { operationSchemas } from '../../../contracts/operations.js';
import type { ApplyChangesResult } from '../../../contracts/project.js';
import { unavailableTarget } from '../policy.js';
import type { ExternalInput } from '../operation-target.js';
import type { ProjectWorkspace } from '../../../project/workspace.js';
import { buildTransitionItems, normalizeTransitionMutations } from '../../../project/screen-transitions.js';
import { readSnapshotTopology } from '../../../project/snapshot-topology.js';

export async function replaySourceResult(workspace: ProjectWorkspace, name: OperationName, input: ExternalInput,
  receipt: ApplyChangesResult, resume: () => Promise<unknown>): Promise<unknown> {
  switch (name) {
    case 'design_ensure_project_canvas': return { initialized: receipt.changedPaths.length > 0 };
    case 'design_update_project':
    case 'design_apply_changes':
    case 'design_patch_files':
    case 'design_restore_snapshot':
    case 'design_set_project_design_system': return receipt;
    case 'design_edit_project_metadata': {
      const { name, description } = await workspace.readManifest(receipt.workingCopyId, receipt.afterSnapshot);
      return { name, description: description ?? null };
    }
    case 'design_rename_canvas': {
      const { canvasId, name: canvasName } = operationSchemas.design_rename_canvas.parse(input);
      return { canvasId, name: canvasName, previousRevision: receipt.previousRevision, contentRevision: receipt.contentRevision };
    }
    case 'design_create_artboard':
      return receipt.artboardPatch ? { ...receipt, artboardId: receipt.artboardPatch.artboardId } : resume();
    case 'design_set_artboard_appearance':
    case 'design_set_artboard_reference': {
      if (!('artboardId' in input) || !input.artboardId) return resume();
      const { topology } = await topologyAt(workspace, receipt);
      const artboard = topology.artboards.find(({ value }) => value.id === input.artboardId)?.value;
      if (!artboard) throw unavailableTarget();
      return { ...receipt, artboardId: artboard.id, borderRadius: artboard.borderRadius, artboard };
    }
    case 'design_set_screen_transitions': {
      const inputIds = new Set(normalizeTransitionMutations(operationSchemas.design_set_screen_transitions.parse(input)).map(item => item.artboardId));
      const { topology } = await topologyAt(workspace, receipt);
      const updatedArtboards = topology.artboards.filter(({ value }) => inputIds.has(value.id))
        .map(({ value }) => ({ artboardId: value.id, transitions: value.transitions ?? [] }));
      return { ...receipt, updatedArtboards, transitions: buildTransitionItems(topology).filter(({ artboardId }) => inputIds.has(artboardId)) };
    }
    default: return resume();
  }
}

async function topologyAt(workspace: ProjectWorkspace, receipt: ApplyChangesResult) {
  return readSnapshotTopology(await workspace.openSnapshot(receipt.workingCopyId, receipt.afterSnapshot, { requireSaved: true }));
}
