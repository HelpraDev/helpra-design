import { browserUuid } from '../shared/browser-uuid.js';
import { generatedArtboardId } from "./artboardId.js";
import { useEffect, useRef, useState } from "react";
import { localized } from "./localizedCopy.js";
import type { ArtboardTopologyPatch } from "../contracts/artboard-topology.js";
import type { Artboard } from "../contracts/project.js";
import { errorMessage, type DesignClient } from "./api.js";
import { emptyArtboardAppearance, nearbyArtboardPlacement, runCreateArtboardOp, runDuplicateArtboardOp, type ExactClonePlacement, type GhostPlacementState } from "./canvasPlacementOps.js";
import { placeArtboard } from "../project/artboard-placement.js";
import type { OpenProject } from "./models.js";
import { artboardEditSchema, type ArtboardEdit } from "./projectArtboardEdits.js";
import type { useProject } from "./useProject.js";
import { workingCopyHistory, samePosition, type ArtboardPosition, type CanvasEdit, type HistoryDirection, type MoveEdit } from "./canvasHistory.js";
import { artboardGroupCommands } from "./artboardGroupCommands.js";
import { matchesArtboardPositions } from "./useArtboardPositions.js";

export function useArtboardCommands({ client, state, project, clearSelection, select, selectGroup, notice }: {
  client: DesignClient; state: ReturnType<typeof useProject>; project: OpenProject;
  clearSelection(): void; select(boardId: string, pageId: string): void; notice(message: string): void;
  selectGroup(ids: readonly string[], pageId: string): void;
}) {
  const [busy, setBusy] = useState(false);
  const [latestBlankId, setLatestBlankId] = useState("");
  const locked = useRef(false);
  const historyWrite = useRef(false);
  const requestedHistory = useRef<HistoryDirection | null>(null);
  const history = workingCopyHistory(project.workingCopyId, client.personalOwnerId);
  const current = useRef(state);
  current.current = state;
  const canDelete = client.can("design_delete_artboard") && client.can("design_restore_artboard");
  const group = artboardGroupCommands({ client, workingCopyId: project.workingCopyId, read: () => current.current,
    run, history, clearSelection, selectGroup, notice });

  async function run(edit: () => Promise<void>, recordsHistory = false): Promise<boolean> {
    if (locked.current) return false;
    locked.current = true;
    historyWrite.current = recordsHistory;
    setBusy(true);
    try { await edit(); return true; }
    catch (error) { requestedHistory.current = null; notice(errorMessage(error)); return false; }
    finally { locked.current = false; historyWrite.current = false; setBusy(false); }
  }

  function findBoard(id: string) {
    return current.current.topology.artboards.find(({ value }) => value.id === id)?.value;
  }

  function patchFor(board: Artboard): ArtboardTopologyPatch | undefined {
    const { topology } = current.current;
    const entry = topology.artboards.find(entry => entry.value.id === board.id);
    const page = topology.pages.find(entry => entry.value.id === board.pageId)?.value;
    const index = entry && page ? page.artboardPaths.indexOf(entry.path) : -1;
    if (!entry || index < 0) return;
    return { artboardId: board.id, pageId: board.pageId, path: entry.path, index, artboard: board };
  }

  async function applyInsertion(result: Omit<ArtboardEdit, "previousRevision"> & { previousRevision?: string }, isCurrent: () => boolean) {
    if (!isCurrent()) return;
    const { previousRevision } = result;
    if (!previousRevision || !state.applyArtboardEdit({ ...result, previousRevision })) await state.refresh();
  }

  async function insertOptimistically(patch: ArtboardTopologyPatch, isCurrent: () => boolean, save: () => Promise<void>) {
    const { artboardId, pageId } = patch;
    const previous = current.current.selectedId;
    state.setPendingArtboard(patch);
    select(artboardId, pageId);
    try {
      await save();
    } catch (error) {
      if (!isCurrent()) return;
      if (current.current.selectedId === artboardId) {
        const old = current.current.topology.artboards.find(entry => entry.value.id === previous)?.value;
        if (old) select(old.id, old.pageId);
        else clearSelection();
      }
      throw error;
    } finally { if (isCurrent()) state.setPendingArtboard(null); }
  }

  function create(ghost: Extract<GhostPlacementState, { kind: "create" }>, pageId: string, x: number, y: number) {
    return run(() => state.enqueueMutation(async (contentRevision, isCurrent) => {
      const operationId = `create-ab-${browserUuid()}`;
      const id = await generatedArtboardId(project.workingCopyId, operationId);
      if (!isCurrent()) return;
      const page = current.current.topology.pages.find(entry => entry.value.id === pageId);
      if (!page) return;
      const appearance = emptyArtboardAppearance();
      const patch: ArtboardTopologyPatch = {
        artboardId: id, pageId, path: page.path.replace(/[^/]+$/, `artboards/${id}/artboard.json`),
        index: page.value.artboardPaths.length,
        artboard: {
          schemaVersion: 1, id, pageId, name: ghost.name, order: page.value.artboardPaths.length,
          position: { x, y }, viewport: { width: ghost.width, height: ghost.height },
          ...appearance, borderRadius: ghost.borderRadius, scenario: { id: "default" },
          entrypoint: { kind: "html", path: `src/screens/${id}.html` },
        },
      };
      setLatestBlankId(id);
      await insertOptimistically(patch, isCurrent, async () => {
        const result = await runCreateArtboardOp(client, { ...project, contentRevision }, ghost, pageId, x, y, operationId, appearance);
        await applyInsertion(result, isCurrent);
      });
    }));
  }

  function duplicate(sourceId: string, target?: ExactClonePlacement) {
    async function prepareDuplicate(isCurrent: () => boolean) {
      const operationId = `dup-${browserUuid()}`;
      const id = await generatedArtboardId(project.workingCopyId, operationId, sourceId);
      if (!isCurrent()) return;
      const { topology } = current.current;
      const board = topology.artboards.find(({ value }) => value.id === sourceId)?.value;
      const page = board && topology.pages.find(({ value }) => value.id === (target?.targetPageId ?? board.pageId));
      if (!board || !page) return;
      const pageId = page.value.id;
      const siblings = topology.artboards.flatMap(({ value }) => value.pageId === pageId ? [value] : []);
      const patch: ArtboardTopologyPatch = {
        artboardId: id, pageId, path: page.path.replace(/[^/]+$/, `artboards/${id}/artboard.json`),
        index: page.value.artboardPaths.length,
        artboard: {
          ...board, id, pageId, name: board.name + " copy", approval: undefined, reference: undefined, transitions: undefined,
          order: Math.max(-1, ...siblings.map(item => item.order)) + 1,
          position: target?.position ?? placeArtboard(siblings, board.viewport, nearbyArtboardPlacement(board.id)),
        },
      };
      const save = async (contentRevision: string, stillCurrent: () => boolean) => {
        const result = await runDuplicateArtboardOp(client, { ...project, contentRevision }, sourceId, operationId, target);
        await applyInsertion(result, stillCurrent);
      };
      return { patch, save };
    }

    if (!target) return run(() => state.enqueueMutation(async (revision, isCurrent) => {
      const edit = await prepareDuplicate(isCurrent);
      if (edit) await insertOptimistically(edit.patch, isCurrent, () => edit.save(revision, isCurrent));
    }));

    return run(async () => {
      const isCurrent = () => current.current.project?.workingCopyId === project.workingCopyId;
      const edit = await prepareDuplicate(isCurrent);
      if (edit) await insertOptimistically(edit.patch, isCurrent, () => state.enqueueMutation(edit.save));
    });
  }

  function remove(board: Artboard) {
    if (!canDelete) return;
    return run(async () => {
      const operationId = await deleteBoard(board.id);
      if (operationId) history.remember({ kind: "delete", boardId: board.id, operationId });
    }, true);
  }

  function deleteBoard(boardId: string) {
    return state.enqueueMutation(async (expectedRevision, isCurrent) => {
      const board = findBoard(boardId);
      const patch = board && patchFor(board);
      if (!patch) return;
      const operationId = `del-ab-${browserUuid()}`;
      const wasSelected = current.current.selectedId === boardId;
      if (wasSelected) clearSelection();
      state.applyArtboardPatch({ ...patch, artboard: null });
      try {
        const result = await client.operation("design_delete_artboard", {
          workingCopyId: project.workingCopyId, operationId, expectedRevision, artboardId: boardId,
        }, artboardEditSchema);
        if (!isCurrent()) return;
        if (!state.applyArtboardEdit(result)) await state.refresh();
        return operationId;
      } catch (error) {
        if (!isCurrent()) return;
        state.applyArtboardPatch(patch);
        if (wasSelected && !current.current.selectedId) select(patch.artboardId, patch.pageId);
        throw error;
      }
    });
  }

  function queueMove(edit: MoveEdit, direction: HistoryDirection, remember = false): boolean {
    const forward = edit.kind === "move" ? [edit] : edit.moves;
    const moves = direction === "redo" ? forward : forward.map(move => ({ ...move, from: move.to, to: move.from }));
    if (!matchesArtboardPositions(current.current.topology, moves)) return false;
    if (remember) history.remember(edit);
    else history.transfer(direction);
    void state.saveArtboardPositions(moves).then(saved => {
      if (saved) return;
      history.forget(edit);
      if (edit.kind === "move-group") notice(localized("Координаты выбранных макетов изменились."));
    }, error => {
      history.forget(edit);
      notice(errorMessage(error));
    });
    return true;
  }

  function moveGroup(boards: readonly Artboard[], delta: ArtboardPosition): void {
    if (locked.current || !group.canMove || boards.length < 2 || (!delta.x && !delta.y)) return;
    const moves = boards.map(({ id, pageId, position }) => ({
      boardId: id, pageId, from: position,
      to: { x: position.x + delta.x, y: position.y + delta.y },
    }));
    queueMove({ kind: "move-group", moves }, "redo", true);
  }

  function move(board: Artboard, position: ArtboardPosition): void {
    if (locked.current || !client.can("design_set_artboard_appearance") || samePosition(board.position, position)) return;
    queueMove({ kind: "move", boardId: board.id, pageId: board.pageId, from: board.position, to: position }, "redo", true);
  }

  function restoreBoard(operationId: string) {
    return state.enqueueMutation(async (expectedRevision, isCurrent) => {
      const result = await client.operation("design_restore_artboard", {
        workingCopyId: project.workingCopyId, operationId: `undo-ab-${browserUuid()}`,
        expectedRevision, deletionOperationId: operationId,
      }, artboardEditSchema);
      if (!isCurrent()) return false;
      if (!state.applyArtboardEdit(result)) await state.refresh();
      const board = result.artboardPatch?.artboard;
      const { topology, selectedCanvasId, selectedPageId, allPages } = current.current;
      const page = topology.pages.find(({ value }) => value.id === board?.pageId)?.value;
      if (board && page?.canvasId === selectedCanvasId && (allPages || !selectedPageId || selectedPageId === board.pageId)) {
        select(board.id, board.pageId);
      }
      return true;
    });
  }

  function replay(direction: HistoryDirection): boolean {
    if (locked.current) {
      if (historyWrite.current) requestedHistory.current = direction;
      return historyWrite.current;
    }
    for (let edit = history.peek(direction); edit; edit = history.peek(direction)) {
      if (edit.kind === "move-group" && group.canMove && queueMove(edit, direction)) return true;
      if (edit.kind === "move" && client.can("design_set_artboard_appearance") && queueMove(edit, direction)) return true;
      if (edit.kind === "delete-group" && group.replayDeletion(edit, direction)) return true;
      if (edit.kind === "delete" && canDelete && Boolean(findBoard(edit.boardId)) === (direction === "redo")) {
        void replayDeletion(edit, direction);
        return true;
      }
      history.forget(edit);
    }
    return false;
  }

  function replayDeletion(edit: Extract<CanvasEdit, { kind: "delete" }>, direction: HistoryDirection) {
    return run(async () => {
      if (direction === "undo") {
        if (!await restoreBoard(edit.operationId)) return;
      } else {
        const operationId = await deleteBoard(edit.boardId);
        if (!operationId) { history.forget(edit); return; }
        edit.operationId = operationId;
      }
      history.transfer(direction);
    }, true);
  }

  useEffect(() => {
    if (busy || !requestedHistory.current) return;
    const direction = requestedHistory.current;
    requestedHistory.current = null;
    replay(direction);
  });

  return { busy, latestBlankId, canDelete, create, duplicate, remove, move, moveGroup, replay, group, history };
}
