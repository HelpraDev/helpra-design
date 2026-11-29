import type { Artboard, Located, WorkspaceService } from '../contracts/project.js';
import { DesignError } from '../contracts/common.js';
import { isEmptySketch } from '../project/artboard-source.js';
import { screenRecipePath } from '../project/screen-definitions.js';
import { DRAWING_GEOMETRY_MAX_BYTES, type AnchorResolution, type CreateThreadInput, type Thread } from '../contracts/review.js';

export function drawingGeometryAnchor(thread: Thread, artboards: readonly Located<Artboard>[]): AnchorResolution {
  const anchor = thread.target;
  const board = artboards.find(({ value }) => value.id === anchor.artboardId)?.value;
  const { width, height } = thread.observed.viewport;
  if (!board) return { status: 'missing', anchor, reason: 'The drawing artboard no longer exists' };
  if (board.viewport.width !== width || board.viewport.height !== height) {
    return { status: 'candidate', anchor, reason: 'The drawing artboard viewport changed' };
  }
  return { status: 'exact', anchor, rect: anchor.rect };
}

export async function assertEmptySketchDrawing(
  workspace: WorkspaceService,
  input: CreateThreadInput,
  boards: ReadonlyMap<string, Artboard>,
): Promise<void> {
  const { workingCopyId, observed: { contentRevision }, drawingGeometry } = input;
  if (!drawingGeometry || (await workspace.revision(workingCopyId)).contentRevision !== contentRevision) {
    throw new DesignError('validation_stale', 'Unrendered drawings require the current saved artboard source');
  }
  const reader = await workspace.openSnapshot(workingCopyId, contentRevision, { readOnly: true });
  for (const layer of drawingGeometry.layers) {
    const entrypoint = boards.get(layer.artboardId)?.entrypoint;
    if (entrypoint?.kind !== 'html' || !isEmptySketch(reader, entrypoint.path)) {
      throw new DesignError('validation_stale', 'A ready render is required to comment on a populated artboard');
    }
    await reader.readBytes(entrypoint.path);
    await reader.readBytes(screenRecipePath(entrypoint.path));
  }
}

export function drawingObservation(
  { observed, drawingGeometry: drawing, target }: CreateThreadInput,
  currentBoard: Artboard,
  savedArtboards: ReadonlyMap<string, Artboard>,
  currentArtboards: ReadonlyMap<string, Artboard>,
): Thread['observed'] {
  if (!drawing) return observed;
  if (Buffer.byteLength(JSON.stringify(drawing), 'utf8') > DRAWING_GEOMETRY_MAX_BYTES) {
    throw new DesignError('invalid_input', 'Drawing geometry exceeds the 256 KiB limit');
  }
  if (target.kind !== 'region' || !target.rect) {
    throw new DesignError('invalid_input', 'Drawing comments must use a region anchor');
  }
  const { bounds } = drawing;
  if (
    bounds.x !== target.rect.x ||
    bounds.y !== target.rect.y ||
    bounds.width !== target.rect.width ||
    bounds.height !== target.rect.height
  ) {
    throw new DesignError('invalid_input', 'Drawing geometry bounds must match the target region rectangle');
  }
  if (drawing.pin.artboardId !== target.artboardId || !drawing.layers.some((layer) => layer.artboardId === target.artboardId)) {
    throw new DesignError('invalid_input', 'Drawing geometry pin and layers must match the target artboard');
  }
  const hintPoint = target.hints?.relativePoint;
  if (
    hintPoint &&
    (Math.abs(hintPoint.x - drawing.pin.x) > 1 || Math.abs(hintPoint.y - drawing.pin.y) > 1)
  ) {
    throw new DesignError('invalid_input', 'Drawing target hint relativePoint must match drawingGeometry.pin');
  }
  const primaryBoard = savedArtboards.get(target.artboardId);
  if (!primaryBoard) throw new DesignError('missing_reference', 'Drawing target artboard does not exist in this revision');
  if ('kind' in observed) {
    if (primaryBoard.theme !== observed.theme || primaryBoard.scenario.id !== observed.scenario ||
      primaryBoard.viewport.width !== observed.viewport.width || primaryBoard.viewport.height !== observed.viewport.height) {
      throw new DesignError('source_conflict', 'Drawing geometry does not match the saved artboard scene');
    }
  }
  for (const layer of drawing.layers) {
    const board = savedArtboards.get(layer.artboardId);
    if (!board) throw new DesignError('missing_reference', 'Drawing layer references an unknown artboard', { targetId: layer.artboardId });
    if (board.pageId !== primaryBoard.pageId) {
      throw new DesignError('invalid_input', 'Drawing layers must all belong to the same page');
    }
    if (layer.viewport.width !== board.viewport.width || layer.viewport.height !== board.viewport.height) {
      throw new DesignError('invalid_input', 'Drawing layer viewport must match the artboard viewport', { targetId: layer.artboardId });
    }
    const liveLayerBoard = currentArtboards.get(layer.artboardId);
    if (!liveLayerBoard || liveLayerBoard.pageId !== currentBoard.pageId) {
      throw new DesignError('missing_reference', 'Drawing layer artboard no longer exists on the current page', { targetId: layer.artboardId });
    }
  }
  return 'kind' in observed ? { ...observed, background: primaryBoard.background } : observed;
}
