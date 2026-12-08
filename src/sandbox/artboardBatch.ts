import { browserUuid } from '../shared/browser-uuid.js';
import { artboardSchema, batchTopologyInputSchema } from '../contracts/project.js';
import type { ArtboardTopologyPatch } from '../contracts/artboard-topology.js';
import { ApiError } from '../ui/ApiError.js';
import { patchArtboard } from '../ui/projectArtboardEdits.js';
import { boardPath } from './project.js';
import { missingSandboxItem, type SandboxState } from './SandboxState.js';
import type { BatchTopologyInput } from '../project/topology.js';

export { batchTopologyInputSchema };

export function applyArtboardBatch(state: SandboxState, { operationId, steps }: BatchTopologyInput) {
  let topology = state.topology;
  const deleted: ArtboardTopologyPatch[] = [];
  const results = [];
  for (const step of steps) {
    const board = step.id ? state.board(step.id) : undefined;
    if (!board || step.entity !== 'artboard' || !['move', 'duplicate', 'delete'].includes(step.kind)) {
      throw new ApiError('invalid_input', 'Expected a batch of artboard edits.');
    }
    if (!topology.artboards.some(({ value }) => value.id === board.id)) return missingSandboxItem();
    const previous = state.boardPatch(board);
    const pageId = step.parentId ?? board.pageId;
    const page = topology.pages.find(({ value }) => value.id === pageId)?.value ?? missingSandboxItem();
    if (step.kind === 'delete') {
      deleted.push(previous);
      topology = patchArtboard(topology, { ...previous, artboard: null });
      results.push([{ id: board.id, entity: 'artboard' }]);
      continue;
    }
    const duplicate = step.kind === 'duplicate';
    const id = duplicate ? 'artboard-' + browserUuid() : board.id;
    const movingPage = pageId !== board.pageId;
    if (movingPage && !duplicate) topology = patchArtboard(topology, { ...previous, artboard: null });
    const order = duplicate || movingPage
      ? Math.max(-1, ...topology.artboards.filter(({ value }) => value.pageId === pageId).map(({ value }) => value.order)) + 1
      : board.order;
    const next = artboardSchema.parse({ ...board, id, pageId, order,
      position: step.value?.position ?? board.position,
      ...(duplicate && { name: `${board.name} copy`, reference: undefined, approval: undefined, transitions: undefined }),
    });
    topology = patchArtboard(topology, { artboardId: id, artboard: next, pageId,
      path: duplicate ? boardPath(id, pageId) : previous.path, index: duplicate || movingPage ? page.artboardPaths.length : previous.index });
    results.push([{ id, entity: 'artboard' }]);
  }
  if (deleted.length) state.deleted.set(operationId, deleted);
  return { ...state.commitTopology(topology), steps: results };
}
