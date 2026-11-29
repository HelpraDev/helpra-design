import { generatedArtboardId } from "./artboardId.js";
import { localized } from "./localizedCopy.js";
import { useEffect, useRef, useState } from "react";
import type { ArtboardTopologyPatch } from "../contracts/artboard-topology.js";
import type { Artboard } from "../contracts/project.js";
import { errorMessage, type DesignClient } from "./api.js";
import { emptyArtboardAppearance, runGhostPlacementOp, type GhostPlacementState } from "./canvasPlacementOps.js";
import type { OpenProject } from "./models.js";
import { artboardEditSchema } from "./projectArtboardEdits.js";
import type { useProject } from "./useProject.js";

type Position = Artboard["position"];
type Undo = { kind: "delete"; operationId: string } | { kind: "move"; boardId: string; from: Position; to: Position };

export function useArtboardCommands({ client, state, project, clearSelection, select, notice }: {
  client: DesignClient; state: ReturnType<typeof useProject>; project: OpenProject;
  clearSelection(): void; select(boardId: string, pageId: string): void; notice(message: string): void;
}) {
  const [busy, setBusy] = useState(false);
  const [latestBlankId, setLatestBlankId] = useState("");
  const locked = useRef(false);
  const undoableWrite = useRef(false);
  const undoRequested = useRef(false);
  const history = useRef<Undo[]>([]);
  const current = useRef(state);
  current.current = state;
  const canDelete = client.can("design_delete_artboard") && client.can("design_restore_artboard");

  function remember(edit: Undo) {
    history.current.push(edit);
    if (history.current.length > 50) history.current.shift();
  }
  async function run(edit: () => Promise<void>, undoable = false): Promise<boolean> {
    if (locked.current) return false;
    locked.current = true;
    undoableWrite.current = undoable;
    setBusy(true);
    try { await edit(); return true; }
    catch (error) { undoRequested.current = false; notice(errorMessage(error)); return false; }
    finally { locked.current = false; undoableWrite.current = false; setBusy(false); }
  }

  function patchFor(board: Artboard): ArtboardTopologyPatch | undefined {
    const { topology } = current.current;
    const entry = topology.artboards.find(entry => entry.value.id === board.id);
    const page = topology.pages.find(entry => entry.value.id === board.pageId)?.value;
    const index = entry && page ? page.artboardPaths.indexOf(entry.path) : -1;
    if (!entry || index < 0) return;
    return { artboardId: board.id, pageId: board.pageId, path: entry.path, index, artboard: board };
  }

  function create(ghost: GhostPlacementState, canvasId: string, pageId: string, x: number, y: number) {
    return run(() => state.enqueueMutation(async (contentRevision, isCurrent) => {
      const operationId = `create-ab-${crypto.randomUUID()}`;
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
      const previous = current.current.selectedId;
      setLatestBlankId(id);
      state.setPendingArtboardId(id);
      state.applyArtboardPatch(patch);
      select(id, pageId);
      try {
        const result = await runGhostPlacementOp(client, { ...project, contentRevision }, ghost, canvasId, pageId, x, y, operationId, appearance);
        if (!isCurrent()) return;
        if (!result.previousRevision || !state.applyArtboardEdit({ ...result, previousRevision: result.previousRevision })) await state.refresh();
      } catch (error) {
        if (!isCurrent()) return;
        state.applyArtboardPatch({ ...patch, artboard: null });
        const old = current.current.topology.artboards.find(entry => entry.value.id === previous)?.value;
        if (current.current.selectedId === id) {
          if (old) select(old.id, old.pageId);
          else clearSelection();
        }
        throw error;
      } finally { if (isCurrent()) state.setPendingArtboardId(""); }
    }));
  }

  function remove(board: Artboard) {
    if (!canDelete) return;
    return run(() => state.enqueueMutation(async (expectedRevision, isCurrent) => {
      const latestBoard = current.current.topology.artboards.find(entry => entry.value.id === board.id)?.value;
      const patch = latestBoard && patchFor(latestBoard);
      if (!patch) return;
      const operationId = `del-ab-${crypto.randomUUID()}`;
      const selection = current.current.topology.artboards.find(entry => entry.value.id === current.current.selectedId)?.value;
      clearSelection();
      state.applyArtboardPatch({ ...patch, artboard: null });
      try {
        const result = await client.operation("design_delete_artboard", {
          workingCopyId: project.workingCopyId, operationId, expectedRevision, artboardId: board.id,
        }, artboardEditSchema);
        if (!isCurrent()) return;
        remember({ kind: "delete", operationId });
        if (!state.applyArtboardEdit(result)) await state.refresh();
      } catch (error) {
        if (!isCurrent()) return;
        state.applyArtboardPatch(patch);
        if (selection && !current.current.selectedId) select(selection.id, selection.pageId);
        throw error;
      }
    }), true);
  }

  function move(board: Artboard, position: Position) {
    return run(async () => {
      if (!await state.editArtboardProperties(board, { appearance: { position } })) return;
      remember({ kind: "move", boardId: board.id, from: board.position, to: position });
    }, true);
  }
  function undo(): boolean {
    if (locked.current) {
      if (undoableWrite.current) undoRequested.current = true;
      return undoableWrite.current;
    }
    const edit = history.current.at(-1);
    if (!edit) return false;
    void run(async () => {
      if (edit.kind === "delete") {
        const restored = await state.enqueueMutation(async (expectedRevision, isCurrent) => {
          const result = await client.operation("design_restore_artboard", {
            workingCopyId: project.workingCopyId, operationId: `undo-ab-${crypto.randomUUID()}`,
            expectedRevision, deletionOperationId: edit.operationId,
          }, artboardEditSchema);
          if (!isCurrent()) return false;
          if (!state.applyArtboardEdit(result)) await state.refresh();
          const board = result.artboardPatch?.artboard;
          if (board) select(board.id, board.pageId);
          return true;
        });
        if (!restored) return;
      } else {
        const board = current.current.topology.artboards.find(entry => entry.value.id === edit.boardId)?.value;
        if (!board || board.position.x !== edit.to.x || board.position.y !== edit.to.y) throw new Error(localized("Положение макета изменилось после перемещения"));
        if (!await state.editArtboardProperties(board, { appearance: { position: edit.from } })) return;
      }
      history.current.pop();
    });
    return true;
  }

  useEffect(() => {
    if (busy || !undoRequested.current) return;
    undoRequested.current = false;
    undo();
  });

  return { busy, latestBlankId, canDelete, create, remove, move, undo };
}
