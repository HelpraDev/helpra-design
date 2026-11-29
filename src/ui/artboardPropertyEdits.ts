import { z } from "zod";
import type { SetArtboardAppearanceInput } from "../contracts/artboard-appearance.js";
import type { Artboard } from "../contracts/project.js";
import { updateArtboardProperties } from "../project/artboard-properties.js";
import { artboardAppearanceUpdateSchema } from "./projectSourceEvents.js";
import type { Topology } from "./models.js";

export type AppearancePatch = Pick<SetArtboardAppearanceInput,
  "name" | "background" | "theme" | "borderRadius" | "viewport" | "width" | "height" | "position" | "x" | "y">;

export type ArtboardAlignment = "left" | "center" | "right" | "top" | "bottom";

export type ArtboardPropertyEdit =
  | { appearance: AppearancePatch }
  | { alignment: ArtboardAlignment }
  | { reference: { isReference: boolean; referenceNote?: string | null } };

export function alignmentPatch(topology: Topology, board: Artboard, alignment: ArtboardAlignment) {
  const siblings = topology.artboards.flatMap(({ value }) =>
    value.pageId === board.pageId && value.id !== board.id ? [value] : []);
  if (!siblings.length) return;
  if (alignment === "top") return { y: Math.min(...siblings.map(item => item.position.y)) };
  if (alignment === "bottom") {
    const bottom = Math.max(...siblings.map(item => item.position.y + item.viewport.height));
    return { y: Math.round(bottom - board.viewport.height) };
  }
  const left = Math.min(...siblings.map(item => item.position.x));
  if (alignment === "left") return { x: left };
  const right = Math.max(...siblings.map(item => item.position.x + item.viewport.width));
  return { x: Math.round(alignment === "center" ? (left + right - board.viewport.width) / 2 : right - board.viewport.width) };
}

export const appearanceResultSchema = artboardAppearanceUpdateSchema.extend({
  contentRevision: z.string(),
  previousRevision: z.string().optional(),
});

export interface PendingArtboardEdits {
  before: Artboard;
  edits: { id: string; change: ArtboardPropertyEdit; updatedAt: string }[];
}

export function applyPendingArtboardEdits(topology: Topology, pending: ReadonlyMap<string, PendingArtboardEdits>): Topology {
  if (!pending.size) return topology;
  return {
    ...topology,
    artboards: topology.artboards.map(entry => {
      const edits = pending.get(entry.value.id)?.edits;
      if (!edits) return entry;
      const value = edits.reduce((board, { change, updatedAt }) => {
        const patch = "alignment" in change ? alignmentPatch(topology, board, change.alignment)
          : "reference" in change ? change.reference : change.appearance;
        return patch ? updateArtboardProperties(board, patch, [], "human", updatedAt) : board;
      }, entry.value);
      return { ...entry, value };
    }),
  };
}
