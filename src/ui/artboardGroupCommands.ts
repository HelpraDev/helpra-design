import { browserUuid } from '../shared/browser-uuid.js';
import { z } from 'zod';
import type { OperationInput } from '../contracts/operations.js';
import type { DesignClient } from './api.js';
import type { CanvasHistory, GroupDeletion, HistoryDirection } from './canvasHistory.js';
import type { GroupMember, Point } from './artboardSelectionGeometry.js';
import { artboardEditSchema } from './projectArtboardEdits.js';
import type { useProject } from './useProject.js';

type Step = OperationInput<'design_batch_topology'>['steps'][number];
const batchResult = artboardEditSchema.extend({ steps: z.array(z.array(z.object({ id: z.string() }))) });
export type RunCanvasCommand = (edit: () => Promise<void>, recordsHistory?: boolean) => Promise<boolean>;

export function artboardGroupCommands({ client, workingCopyId, read, run, history, clearSelection, selectGroup, notice }: {
  client: Pick<DesignClient, 'can' | 'operation'>;
  workingCopyId: string;
  read: () => Pick<ReturnType<typeof useProject>, 'topology' | 'enqueueMutation' | 'refresh'>;
  run: RunCanvasCommand;
  history: CanvasHistory;
  clearSelection(): void;
  selectGroup(ids: readonly string[], pageId: string): void;
  notice(message: string): void;
}) {
  const canBatch = client.can('design_batch_topology');
  const canMove = canBatch && client.can('design_set_artboard_appearance');
  const canClone = canBatch && client.can('design_duplicate_artboard');
  const canDelete = canBatch && client.can('design_delete_artboard') && client.can('design_restore_artboard');
  const find = (id: string) => read().topology.artboards.find(({ value }) => value.id === id)?.value;

  async function batch(steps: Step[], onSaved?: (operationId: string, ids: string[]) => void) {
    if (!steps.length) return;
    const state = read();
    await state.enqueueMutation(async (expectedRevision, isCurrent) => {
      const operationId = 'group-' + browserUuid();
      const result = await client.operation('design_batch_topology', { workingCopyId, expectedRevision, operationId, steps }, batchResult);
      if (!isCurrent()) return;
      onSaved?.(operationId, result.steps.flat().map(item => item.id));
      await state.refresh();
    });
  }

  function clone(members: readonly GroupMember[], pageId: string, origin: Point) {
    if (!canClone || members.length < 2) return;
    return run(async () => {
      let cloned: string[] = [];
      await batch(members.map(member => ({ kind: 'duplicate', entity: 'artboard', id: member.artboardId, parentId: pageId,
        value: { position: { x: origin.x + member.x, y: origin.y + member.y } } })), (_id, ids) => { cloned = ids; });
      if (cloned.length) selectGroup(cloned, pageId);
    });
  }

  function moveToPage(members: readonly GroupMember[], pageId: string, origin: Point) {
    if (!canMove || members.length < 2) return;
    return run(() => batch(members.map(member => ({ kind: 'move', entity: 'artboard', id: member.artboardId, parentId: pageId,
      value: { position: { x: origin.x + member.x, y: origin.y + member.y } } })), clearSelection));
  }

  const deletionSteps = (ids: readonly string[]): Step[] => ids.map(id => ({ kind: 'delete', entity: 'artboard', id }));
  function remove(boardIds: string[]) {
    if (!canDelete || boardIds.length < 2) return;
    return run(() => batch(deletionSteps(boardIds), operationId => {
      notice('');
      history.remember({ kind: 'delete-group', boardIds, operationId, noticeUntil: Date.now() + 8000 });
      clearSelection();
    }), true);
  }

  function replayDeletion(edit: GroupDeletion, direction: HistoryDirection): boolean {
    if (!canDelete || edit.boardIds.some(id => Boolean(find(id)) !== (direction === 'redo'))) return false;
    void run(async () => {
      if (direction === 'redo') {
        await batch(deletionSteps(edit.boardIds), operationId => {
          notice('');
          edit.operationId = operationId;
          edit.noticeUntil = Date.now() + 8000;
          history.transfer(direction);
          clearSelection();
        });
        return;
      }
      const state = read();
      await state.enqueueMutation(async (expectedRevision, isCurrent) => {
        await client.operation('design_restore_artboard', { workingCopyId, expectedRevision, group: true,
          operationId: 'restore-group-' + browserUuid(), deletionOperationId: edit.operationId }, artboardEditSchema);
        if (!isCurrent()) return;
        history.dismissDeletionNotice();
        history.transfer(direction);
        await state.refresh();
      });
    }, true);
    return true;
  }

  return { canMove, canClone, canDelete, clone, moveToPage, remove, replayDeletion };
}
