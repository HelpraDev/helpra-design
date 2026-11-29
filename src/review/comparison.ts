import { commentVisualComparisonSchema, type CommentVisualComparison, type ReviewService, type Thread } from '../contracts/review.js';
import { DesignError } from '../contracts/common.js';
import type { RendererService, CaptureRef, RenderRecord, RenderRequest } from '../contracts/render.js';
import { captureCoversRect, containsRect } from '../contracts/review-geometry.js';

export interface ComparisonEvidence {
  comparison: CommentVisualComparison;
  original?: CaptureRef;
  current?: CaptureRef;
}
interface Ports {
  original(id: string): Promise<CaptureRef>;
  render?(request: RenderRequest): Promise<RenderRecord | undefined>;
  resolve: ReviewService['resolveThreadAnchor'];
  capture?: RendererService['captureRegion'];
  full?: RendererService['captureArtboard'];
}

async function available<T>(read: () => Promise<T>): Promise<T | undefined> {
  try { return await read(); }
  catch (error) {
    if (error instanceof DesignError && ['missing_reference', 'anchor_unresolved', 'build_failed', 'render_not_found',
      'original_capture_unavailable', 'resource_not_found', 'resource_corrupt', 'capture_unavailable', 'service_unavailable', 'resource_limit', 'snapshot_unavailable', 'invalid_input', 'unknown_scenario'].includes(error.code)) return;
    throw error;
  }
}

export async function compareComment(ports: Ports, workingCopyId: string, thread: Thread, contentRevision: string): Promise<ComparisonEvidence> {
  const { target, observed, originalCapture } = thread;
  const saved = originalCapture && await available(() => ports.original(originalCapture.id));
  const original = saved && saved.id === originalCapture?.id && saved.sha256 === originalCapture.sha256 &&
    saved.renderId === observed.renderId && saved.contentRevision === observed.contentRevision && saved.artboardId === target.artboardId &&
    saved.theme === observed.theme && saved.scenario === observed.scenario ? saved : undefined;
  const request = { workingCopyId, contentRevision, artboardId: target.artboardId, theme: observed.theme, scenario: observed.scenario, viewport: observed.viewport };
  const { render: renderFrame, full, capture } = ports;
  const rendered = renderFrame && await available(() => renderFrame(request));
  const render = rendered?.status === 'ready' && rendered.projectId === thread.projectId && rendered.workingCopyId === workingCopyId &&
    rendered.artboardId === target.artboardId && rendered.contentRevision === contentRevision && rendered.scenario === observed.scenario &&
    rendered.theme === observed.theme && rendered.viewport.width === observed.viewport.width && rendered.viewport.height === observed.viewport.height ? rendered : undefined;
  const anchor = render && await available(() => ports.resolve(workingCopyId, thread, render.renderId));
  const anchorResolved = Boolean(anchor && anchor.status === 'exact' && anchor.rect && anchor.renderId === render?.renderId);
  let current: CaptureRef | undefined;
  if (render && anchorResolved && anchor?.rect) {
    const { rect } = anchor;
    const scale = original?.scale === 2 || original?.scale === 3 ? original.scale : 1;
    const insideViewport = containsRect({ x: 0, y: 0, ...render.viewport }, rect);
    const result = original && !original.rect && full ? await available(() => full({ ...request, scale,
      fullPage: !insideViewport || original.height > scale * observed.viewport.height || original.width > scale * observed.viewport.width })) :
      capture ? await available(() => capture({ workingCopyId, renderId: render.renderId, rect, scale })) : undefined;
    if (result?.renderId === render.renderId && result.contentRevision === contentRevision &&
      result.artboardId === target.artboardId && captureCoversRect(result, rect)) current = result;
  }
  const warningCode = !original ? 'missing_original_snapshot' : !render ? 'render_unavailable' : !anchorResolved ? 'unresolved_anchor' : !current ? 'render_unavailable' : undefined;
  return { comparison: commentVisualComparisonSchema.parse({ threadId: thread.id, originalAttachmentId: originalCapture?.id,
    originalAvailable: Boolean(original), currentRenderId: render?.renderId, currentAvailable: Boolean(current), anchorResolved, warningCode,
    viewModes: original && current ? ['side_by_side', 'swipe', 'onion_skin'] : [] }), original, current };
}
