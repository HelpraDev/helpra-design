import { replayInteractions, visualDiff } from './interactive-capture.js';
import type { CaptureComparison, CaptureInteractions } from '../contracts/visual-replay.js';
import { assertPixels } from './budgets.js';
import { randomUUID } from 'node:crypto';
import { DesignError, type Rect } from '../contracts/common.js';
import { screenshotArtboardInputSchema, screenshotRegionInputSchema, type ArtboardCaptureOverlay, type AnnotationProvider, type AnnotationSnapshot, type CaptureRef, type CaptureRegionInternalOptions, type RenderAnnotation, type RenderRecord, type ScreenshotArtboardInput, type ScreenshotRegionInput } from '../contracts/render.js';
import { hashBytes } from '../project/paths.js';
import { readDocumentSize, ReplayBrowser, type Replay } from './replay.js';
import { overlayAnnotations, overlayCommentPins, overlayDrawingStrokes } from './annotations.js';
import { ResourceStore } from './resources.js';

export interface CapturePorts { maximumPixels?: number; render(input: ScreenshotArtboardInput): Promise<RenderRecord>; getRender(id: string): Promise<RenderRecord>; browser: ReplayBrowser; resources: ResourceStore; annotationProvider?(): AnnotationProvider | undefined; onRegionReplay?(record: RenderRecord, replay: Replay): Promise<void> }
export function pngDimensions(bytes: Uint8Array): { width: number; height: number } {
 const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
 if (bytes.length < 24 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a) throw new DesignError('capture_unavailable', 'Browser did not return a PNG');
 return { width: view.getUint32(16), height: view.getUint32(20) };
}
export function boundedRect(rect: Rect, bounds: { width: number; height: number }, padding = 0): Rect {
 if (![rect.x, rect.y, rect.width, rect.height, bounds.width, bounds.height, padding].every(Number.isFinite) || rect.x < 0 || rect.y < 0 || rect.width <= 0 || rect.height <= 0 || padding < 0 || rect.x + rect.width > bounds.width + 0.01 || rect.y + rect.height > bounds.height + 0.01) throw new DesignError('invalid_input', 'Region must lie inside logical artboard bounds');
 const x = Math.max(0, rect.x - padding), y = Math.max(0, rect.y - padding);
 return { x, y, width: Math.min(bounds.width, rect.x + rect.width + padding) - x, height: Math.min(bounds.height, rect.y + rect.height + padding) - y };
}
async function saveCapture(ports: CapturePorts, record: RenderRecord, replay: Replay, scale: number, options: { fullPage?: boolean; rect?: Rect; annotations?: RenderAnnotation[]; compareAgainst?: CaptureComparison; interactions?: CaptureInteractions }): Promise<CaptureRef> {
 const bounds = options.rect ?? (options.fullPage ? await readDocumentSize(replay.page) : record.viewport);
 assertPixels(bounds.width, bounds.height, scale, ports.maximumPixels);
 const { rect } = options;
 // Playwright clips to the viewport unless fullPage is set, even for document-space crops.
 const fullPage = rect
  ? rect.x + rect.width > record.viewport.width || rect.y + rect.height > record.viewport.height
  : options.fullPage ?? false;
 const bytes = await replay.page.screenshot({ type: 'png', fullPage, clip: rect, animations: 'disabled', caret: 'hide', scale: 'device' })
  .catch(() => { throw new DesignError('capture_unavailable', 'The requested screenshot could not be captured'); });
 const dimensions = pngDimensions(bytes);
 assertPixels(dimensions.width, dimensions.height, 1, ports.maximumPixels);
 const comparison = options.compareAgainst;
 let diff: CaptureRef['visualDiff'];
 if (comparison) {
  const baseline = await ports.resources.getCapture(comparison.captureId);
  const copy = baseline.workingCopyId ?? (await ports.getRender(baseline.renderId)).workingCopyId;
  if (copy !== record.workingCopyId || baseline.artboardId !== record.artboardId) {
   throw new DesignError('invalid_input', 'Baseline capture belongs to another artboard or working copy', { field: 'compareAgainst.captureId', expected: 'capture ID in the same working copy and artboard' });
  }
  assertPixels(baseline.width, baseline.height, 1, ports.maximumPixels);
  const resource = await ports.resources.read(baseline.resource.id);
  if (hashBytes(resource.bytes) !== baseline.sha256) throw new DesignError('resource_corrupt', 'Baseline screenshot hash differs from its capture record');
  const compared = await visualDiff(bytes, resource.bytes, comparison, Math.max(dimensions.width * dimensions.height, baseline.width * baseline.height));
  diff = compared.diff;
  if (compared.mask) diff.resource = await ports.resources.persist(compared.mask, 'image/png', `${record.artboardId}-diff.png`);
 }
 const id = `capture-${randomUUID()}`;
 const sha256 = hashBytes(bytes);
 const resource = await ports.resources.persist(bytes, 'image/png', `${record.artboardId}.png`, id, sha256);
 const capture: CaptureRef = { interactions: options.interactions, visualDiff: diff, workingCopyId: record.workingCopyId, annotations: options.annotations, id, mimeType: 'image/png', ...dimensions, contentRevision: record.contentRevision, renderId: record.renderId, artboardId: record.artboardId, theme: record.theme, scenario: record.scenario, viewport: record.viewport, rect: options.rect, scale, mode: 'scenario-replay', reproducible: replay.reproducible && replay.warnings.length === 0, warnings: replay.warnings, resource, sha256 };
 await ports.resources.saveCapture(capture);
 return capture;
}
export function createCapture(ports: CapturePorts): {
 artboard(input: ScreenshotArtboardInput, annotationSnapshot?: AnnotationSnapshot, reviewOverlay?: ArtboardCaptureOverlay): Promise<CaptureRef>;
 region(input: ScreenshotRegionInput, internal?: CaptureRegionInternalOptions): Promise<CaptureRef>;
 registerSelection(input: { workingCopyId: string; renderId: string; rect: Rect }): string;
} {
 const selections = new Map<string, { workingCopyId: string; renderId: string; rect: Rect; expires: number }>();
 return {
  registerSelection(input) { for (const [key, entry] of selections) if (entry.expires < Date.now()) selections.delete(key); if (selections.size >= 1000) selections.delete(selections.keys().next().value ?? ''); const id = `selection-${randomUUID()}`; selections.set(id, { ...input, expires: Date.now() + 300000 }); return id; },
  async artboard(raw, annotationSnapshot, reviewOverlay) {
   const input = screenshotArtboardInputSchema.parse(raw);
   if (input.annotations && !annotationSnapshot) { const provider = ports.annotationProvider?.(); if (!provider) throw new DesignError('capture_unavailable', 'Annotation provider is unavailable'); annotationSnapshot = await provider(input.workingCopyId); }
   const record = await ports.render({ workingCopyId: input.workingCopyId, artboardId: input.artboardId, contentRevision: input.contentRevision, theme: input.theme, scenario: input.scenario, viewport: input.viewport });
   assertPixels(record.viewport.width, record.viewport.height, input.scale ?? 1, ports.maximumPixels);
   const replay = await ports.browser.open(record, input.scale ?? 1);
   try {
    if (input.interactions) await replayInteractions(replay.page, input.interactions);
    let annotations: RenderAnnotation[] | undefined;
    if (input.annotations && annotationSnapshot) { const set = await annotationSnapshot.resolve(record); const overlay = await overlayAnnotations(replay.page, set.annotations); annotations = overlay.annotations; replay.warnings.push(...set.warnings, ...overlay.warnings); }
    if (reviewOverlay?.drawingStrokes.length) await overlayDrawingStrokes(replay.page, reviewOverlay.drawingStrokes, record.theme);
    if (reviewOverlay?.pins.length) await overlayCommentPins(replay.page, reviewOverlay.pins);
    return await saveCapture(ports, record, replay, input.scale ?? 1, { fullPage: input.fullPage, annotations, compareAgainst: input.compareAgainst, interactions: input.interactions });
   }
   finally { await replay.context.close(); }
  },
  async region(raw, internal) {
   const input = screenshotRegionInputSchema.parse(raw);
   const record = await ports.getRender(input.renderId);
   if (record.workingCopyId !== input.workingCopyId) throw new DesignError('render_not_found', 'Render is not from this working copy');
   const selection = input.selectionId ? selections.get(input.selectionId) : undefined;
   if (input.selectionId && selection && selection.expires < Date.now()) selections.delete(input.selectionId);
   if (input.selectionId && (!selection || selection.renderId !== record.renderId || selection.workingCopyId !== input.workingCopyId || selection.expires < Date.now())) throw new DesignError('selection_unavailable', 'Selection is unavailable or belongs to another render');
   const rect = input.rect ?? selection?.rect;
   if (!rect) throw new DesignError('invalid_input', 'Region required');
   assertPixels(record.viewport.width, record.viewport.height, input.scale ?? 1, ports.maximumPixels);
   const replay = await ports.browser.open(record, input.scale ?? 1);
   try {
    if (internal?.drawingStrokes?.length) {
     await overlayDrawingStrokes(replay.page, internal.drawingStrokes, record.theme);
    }
    const bounds = await readDocumentSize(replay.page);
    const capture = await saveCapture(ports, record, replay, input.scale ?? 1, { rect: boundedRect(rect, bounds, input.padding) });
    if (replay.reproducible && (input.scale ?? 1) === 1 && !internal?.drawingStrokes?.length) {
     await ports.onRegionReplay?.(record, replay).catch(() => undefined);
    }
    return capture;
   } finally { await replay.context.close(); }
  },
 };
}
