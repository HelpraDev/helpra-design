import { browserUuid } from '../shared/browser-uuid.js';
import { useCallback, useMemo, useState, type RefObject } from "react";
import { alignmentPatch, appearanceResultSchema, applyPendingArtboardEdits, type ArtboardPropertyEdit, type PendingArtboardEdits } from "./artboardPropertyEdits.js";
import type { Artboard } from "../contracts/project.js";
import type { DesignClient } from "./api.js";
import type { Topology } from "./models.js";
import type { ArtboardAppearanceUpdate } from "./projectSourceEvents.js";
import type { EnqueueWorkingCopyMutation } from "./workingCopyMutations.js";

export function useArtboardPropertyEdits({ client, workingCopyId, topology, confirmedTopology, enqueueMutation, applyAppearanceUpdate, refresh }: {
  client: DesignClient;
  workingCopyId?: string;
  topology: Topology;
  confirmedTopology: RefObject<Topology>;
  enqueueMutation: EnqueueWorkingCopyMutation;
  applyAppearanceUpdate(update: { previousRevision: string; contentRevision: string; operationId: string; updated: ArtboardAppearanceUpdate[] }): boolean;
  refresh(): Promise<boolean>;
}) {
  const [pending, setPending] = useState<{ workingCopyId: string; boards: Map<string, PendingArtboardEdits> }>();
  const active = pending?.workingCopyId === workingCopyId ? pending?.boards : undefined;
  const visibleTopology = useMemo(() => active ? applyPendingArtboardEdits(topology, active) : topology, [topology, active]);

  const editArtboardProperties = useCallback(async (board: Artboard, change: ArtboardPropertyEdit) => {
    const operation = "reference" in change ? "design_set_artboard_reference" : "design_set_artboard_appearance";
    if (!workingCopyId || !client.can(operation)) return false;
    const id = `appearance-${browserUuid()}`;
    const updatedAt = new Date().toISOString();
    setPending(previous => {
      const boards = new Map(previous?.workingCopyId === workingCopyId ? previous.boards : undefined);
      const group = boards.get(board.id) ?? { before: board, edits: [] };
      boards.set(board.id, { ...group, edits: [...group.edits, { id, change, updatedAt }] });
      return { workingCopyId, boards };
    });

    try {
      return await enqueueMutation(async (expectedRevision, isCurrent) => {
        let patch;
        if ("alignment" in change) {
          const current = confirmedTopology.current;
          const target = current.artboards.find(entry => entry.value.id === board.id)?.value;
          patch = target && alignmentPatch(current, target, change.alignment);
        } else {
          patch = "reference" in change ? change.reference : change.appearance;
        }
        if (!patch) return false;
        const result = await client.operation(operation, {
          workingCopyId, artboardId: board.id, expectedRevision, operationId: id, ...patch,
        }, appearanceResultSchema);
        if (!isCurrent()) return false;
        if (!result.artboard || !applyAppearanceUpdate({
          previousRevision: result.previousRevision ?? expectedRevision,
          contentRevision: result.contentRevision,
          operationId: id,
          updated: [result],
        })) await refresh();
        return true;
      }) ?? false;
    } finally {
      setPending(previous => {
        if (previous?.workingCopyId !== workingCopyId) return previous;
        const group = previous.boards.get(board.id);
        if (!group?.edits.some(edit => edit.id === id)) return previous;
        const boards = new Map(previous.boards);
        const edits = group.edits.filter(edit => edit.id !== id);
        if (edits.length) boards.set(board.id, { ...group, edits });
        else boards.delete(board.id);
        return { workingCopyId, boards };
      });
    }
  }, [client, workingCopyId, confirmedTopology, enqueueMutation, applyAppearanceUpdate, refresh]);

  return { visibleTopology, pendingArtboardEdits: active, editArtboardProperties };
}
