import { browserUuid } from '../shared/browser-uuid.js';
import { useCallback, useMemo, useState, type RefObject } from "react";
import { z } from "zod";
import { artboardPositionUpdateSchema } from "../contracts/artboard-appearance.js";
import type { DesignClient } from "./api.js";
import { samePosition, type ArtboardMove, type ArtboardPosition } from "./canvasHistory.js";
import type { Topology } from "./models.js";
import type { ArtboardAppearanceUpdate } from "./projectSourceEvents.js";
import type { EnqueueWorkingCopyMutation } from "./workingCopyMutations.js";

const layoutResultSchema = z.object({
  previousRevision: z.string().optional(), contentRevision: z.string(),
  artboardPositions: z.array(artboardPositionUpdateSchema).optional(),
});

export function matchesArtboardPositions(topology: Topology, moves: readonly ArtboardMove[]): boolean {
  const boards = new Map(topology.artboards.map(({ value }) => [value.id, value]));
  return moves.every(({ boardId, pageId, from }) => {
    const board = boards.get(boardId);
    return (pageId === undefined || pageId === board?.pageId) && samePosition(board?.position, from);
  });
}

interface PendingLayout {
  operationId: string;
  moves: readonly ArtboardMove[];
}

function applyPendingLayout(topology: Topology, pending: readonly PendingLayout[]): Topology {
  if (!pending.length) return topology;
  const pages = new Map(topology.artboards.map(({ value }) => [value.id, value.pageId]));
  const positions = new Map<string, ArtboardPosition>();
  for (const { moves } of pending) {
    // A newer intent stays visible while earlier receipts advance the confirmed layout.
    if (moves.every(move => pages.has(move.boardId) && (move.pageId === undefined || pages.get(move.boardId) === move.pageId))) {
      for (const move of moves) positions.set(move.boardId, move.to);
    }
  }
  return { ...topology, artboards: topology.artboards.map(entry => {
    const position = positions.get(entry.value.id);
    return position && !samePosition(entry.value.position, position)
      ? { ...entry, value: { ...entry.value, position } } : entry;
  }) };
}

export function useArtboardPositions({ client, workingCopyId, topology, confirmedTopology, enqueueMutation, applyAppearanceUpdate, refresh }: {
  client: DesignClient;
  workingCopyId?: string;
  topology: Topology;
  confirmedTopology: RefObject<Topology>;
  enqueueMutation: EnqueueWorkingCopyMutation;
  applyAppearanceUpdate(update: { previousRevision: string; contentRevision: string; operationId: string; updated: ArtboardAppearanceUpdate[] }): boolean;
  refresh(): Promise<boolean>;
}) {
  const [pending, setPending] = useState<{ workingCopyId: string; layouts: PendingLayout[] }>();
  const layouts = pending?.workingCopyId === workingCopyId ? pending?.layouts : undefined;
  const layoutTopology = useMemo(() => layouts ? applyPendingLayout(topology, layouts) : topology, [topology, layouts]);

  const saveArtboardPositions = useCallback(async (moves: readonly ArtboardMove[]): Promise<boolean> => {
    const first = moves[0];
    if (!workingCopyId || !first) return false;
    const operationId = `move-${browserUuid()}`;
    setPending(current => ({ workingCopyId, layouts: [
      ...(current?.workingCopyId === workingCopyId ? current.layouts : []), { operationId, moves },
    ] }));
    try {
      return await enqueueMutation(async (expectedRevision, isCurrent) => {
        if (!matchesArtboardPositions(confirmedTopology.current, moves)) return false;
        const identity = { workingCopyId, operationId, expectedRevision };
        const result = moves.length === 1
          ? await client.operation("design_set_artboard_appearance", {
            ...identity, artboardId: first.boardId, position: first.to,
          }, layoutResultSchema)
          : await client.operation("design_batch_topology", { ...identity, steps: moves.map(move => ({
            kind: "move", entity: "artboard", id: move.boardId, value: { position: move.to },
          })) }, layoutResultSchema);
        if (!isCurrent()) return false;
        return applyAppearanceUpdate({
          previousRevision: result.previousRevision ?? expectedRevision,
          contentRevision: result.contentRevision, operationId,
          updated: result.artboardPositions ?? moves.map(move => ({ artboardId: move.boardId, position: move.to })),
        }) || await refresh();
      }) ?? false;
    } finally {
      setPending(current => current?.workingCopyId === workingCopyId
        ? { workingCopyId, layouts: current.layouts.filter(layout => layout.operationId !== operationId) }
        : current);
    }
  }, [client, workingCopyId, confirmedTopology, enqueueMutation, applyAppearanceUpdate, refresh]);

  return { layoutTopology, saveArtboardPositions };
}
