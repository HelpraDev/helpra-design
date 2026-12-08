import { describe, expect, it, vi } from 'vitest';
import type { OperationInput, OperationName } from '../../src/contracts/operations.js';
import type { Artboard } from '../../src/contracts/project.js';
import { artboardGroupCommands } from '../../src/ui/artboardGroupCommands.js';
import { CanvasHistory } from '../../src/ui/canvasHistory.js';
import type { Topology } from '../../src/ui/models.js';

const revision = 'sha256:' + 'a'.repeat(64);
function makeBoard(id: string, x: number): Artboard {
  return { schemaVersion: 1, id, pageId: 'overview', name: id, order: x,
    position: { x, y: 40 }, viewport: { width: 200, height: 150 }, theme: 'dark',
    entrypoint: { kind: 'html', path: 'src/overview.html' }, scenario: { id: 'default' } };
}

function fixture(can: (op: OperationName) => boolean = () => true) {
  const artboards = [makeBoard('desktop', 0), makeBoard('mobile', 240)];
  const topology: Topology = { canvases: [], pages: [], artboards: artboards.map(value => ({ value, path: value.id + '.json' })) };
  const history = new CanvasHistory();
  const clearSelection = vi.fn();
  const historyRuns: Promise<boolean>[] = [];
  const operation = vi.fn(async (name: string, input: unknown) => {
    if (name === 'design_restore_artboard') {
      topology.artboards = artboards.map(value => ({ value, path: value.id + '.json' }));
      return {};
    }
    const { steps } = input as OperationInput<'design_batch_topology'>;
    for (const step of steps) {
      if (step.kind === 'delete') topology.artboards = topology.artboards.filter(({ value }) => value.id !== step.id);
      else if (step.kind === 'move') topology.artboards = topology.artboards.map(entry => entry.value.id === step.id
        ? { ...entry, value: { ...entry.value, position: step.value?.position ?? entry.value.position } } : entry);
    }
    return { steps: steps.map(step => [{ id: step.id }]) };
  });
  const commands = artboardGroupCommands({
    client: { can, operation: operation as never }, workingCopyId: 'copy', history,
    read: () => ({ topology, enqueueMutation: async mutation => mutation(revision, () => true), refresh: async () => true }),
    run: edit => {
      const result = edit().then(() => true);
      historyRuns.push(result);
      return result;
    }, clearSelection, selectGroup: vi.fn(), notice: vi.fn(),
  });
  return { artboards, commands, operation, history, clearSelection, flush: () => Promise.all(historyRuns) };
}

describe('artboard group commands', () => {
  it('moves the group to another page in one request with its relative layout', async () => {
    const { artboards, commands, operation, clearSelection } = fixture();
    const members = artboards.map(({ id, position, viewport }) => ({ artboardId: id, ...position, ...viewport }));
    await commands.moveToPage(members, 'destination', { x: 25, y: -6 });
    expect(operation).toHaveBeenCalledTimes(1);
    expect(operation.mock.calls[0]?.[1]).toMatchObject({ steps: [
      { id: 'desktop', parentId: 'destination', value: { position: { x: 25, y: 34 } } },
      { id: 'mobile', parentId: 'destination', value: { position: { x: 265, y: 34 } } },
    ] });
    expect(clearSelection).toHaveBeenCalledOnce();
  });

  it('restores a deletion by receipt and replaces the receipt on redo', async () => {
    const { commands, operation, history, flush } = fixture();
    await commands.remove(['desktop', 'mobile']);
    const edit = history.peek('undo');
    if (edit?.kind !== 'delete-group') throw new Error('Expected a group deletion');
    const first = edit.operationId;
    expect(commands.replayDeletion(edit, 'undo')).toBe(true);
    await flush();
    expect(operation.mock.calls[1]?.slice(0, 2)).toMatchObject(['design_restore_artboard', { group: true, deletionOperationId: first }]);
    expect(commands.replayDeletion(edit, 'redo')).toBe(true);
    await flush();
    expect(history.peek('undo')).toMatchObject({ kind: 'delete-group', boardIds: ['desktop', 'mobile'] });
    expect(edit.operationId).not.toBe(first);
  });

  it('does not attempt writes when group source operations are unavailable', () => {
    const { artboards, commands, operation } = fixture(name => name === 'design_set_artboard_workflow');
    expect([commands.canMove, commands.canClone, commands.canDelete]).toEqual([false, false, false]);
    commands.moveToPage(artboards.map(({ id, position, viewport }) => ({ artboardId: id, ...position, ...viewport })),
      'destination', { x: 3, y: 3 });
    commands.remove(artboards.map(({ id }) => id));
    expect(operation).not.toHaveBeenCalled();
  });
});
