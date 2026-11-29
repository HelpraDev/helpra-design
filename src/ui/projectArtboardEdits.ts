import { z } from "zod";
import { artboardTopologyPatchSchema, type ArtboardTopologyPatch } from "../contracts/artboard-topology.js";
import type { Topology } from "./models.js";

export const artboardEditSchema = z.object({
  previousRevision: z.string(), contentRevision: z.string(),
  artboardPatch: artboardTopologyPatchSchema.optional(),
});
export type ArtboardEdit = z.infer<typeof artboardEditSchema>;

export function patchArtboard(topology: Topology, update: ArtboardTopologyPatch): Topology {
  const artboards = topology.artboards.filter(entry => entry.value.id !== update.artboardId);
  if (update.artboard) artboards.push({ path: update.path, value: update.artboard });
  const pages = topology.pages.map(entry => {
    if (entry.value.id !== update.pageId) return entry;
    const artboardPaths = entry.value.artboardPaths.filter(path => path !== update.path);
    if (update.artboard) artboardPaths.splice(update.index, 0, update.path);
    return { ...entry, value: { ...entry.value, artboardPaths } };
  });
  return { ...topology, pages, artboards };
}
