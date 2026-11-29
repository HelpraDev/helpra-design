import type { PreviewMode } from "../contracts/render.js";

/**
 * A negotiated frame walks its DOM only for a consumer: comment markers on every frame, or the
 * open inspector and region work on the selected frame. Selecting a frame alone is not demand.
 */
export function previewTreeWanted({ mode, selected, inspectorOpen, regionMode }: {
  mode: PreviewMode;
  selected: boolean;
  inspectorOpen: boolean;
  regionMode: boolean;
}): boolean {
  return mode === "comment" || (selected && (inspectorOpen || regionMode));
}
