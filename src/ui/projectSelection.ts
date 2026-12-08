import type { NavigationSelection } from '../contracts/context-navigation.types.js';
import type { Topology } from './models.js';
import { canvasForArtboard } from './scene.js';

/** Resolve navigation independently of whether the selected descriptor is in this page. */
export function projectSelection(
 topology: Topology,
 current: Pick<NavigationSelection, 'artboardId' | 'canvasId'> & { pageId?: string },
 hint: NavigationSelection | undefined,
 complete: boolean,
): NavigationSelection | null {
 const selected = topology.artboards.find(({ value }) => value.id === current.artboardId)?.value;
 const navigation = hint?.artboardId === current.artboardId && topology.pages.some(
  ({ value }) => value.id === hint.pageId && value.canvasId === hint.canvasId,
 ) ? hint : undefined;
 const fallbackCanvasId = topology.canvases.some(({ value }) => value.id === current.canvasId)
  ? current.canvasId
  : !complete && (current.artboardId || current.canvasId) ? '' : topology.canvases[0]?.value.id ?? '';
 const canvasId = selected
  ? canvasForArtboard(topology, selected.id)
  : navigation?.canvasId ?? fallbackCanvasId;
 const canvas = topology.canvases.find(({ value }) => value.id === canvasId);
 const pages = topology.pages.filter(({ value }) => value.canvasId === canvasId);
 // An explicit page with no frame keeps the canvas deselected during refresh.
 if (!current.artboardId && current.pageId !== undefined && current.canvasId === canvasId && canvas) {
  if (!current.pageId || pages.some(({ value }) => value.id === current.pageId))
   return { artboardId: '', canvasId, pageId: current.pageId };
  if (!complete) return null;
 }
 const fallback = complete || !current.artboardId
  ? topology.artboards.find(({ value }) => canvasForArtboard(topology, value.id) === canvasId)?.value
  : undefined;
 const artboard = selected ?? fallback;
 // One-page metadata is unambiguous even without a navigation hint.
 const singlePage = canvas?.value.pagePaths.length === 1
  ? pages.find(page => page.path === canvas.value.pagePaths[0])?.value.id
  : undefined;
 const pageId = artboard?.pageId ?? navigation?.pageId ?? singlePage ?? (complete ? pages[0]?.value.id : undefined) ?? '';
 if (!complete && (!canvas || !pageId || !topology.artboards.some(({ value }) => value.pageId === pageId))) return null;
 return { artboardId: artboard?.id ?? (!complete ? current.artboardId : ''), canvasId, pageId };
}
