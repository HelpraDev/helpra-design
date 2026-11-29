import { DesignError } from '../contracts/common.js';
import type { CaptureRef, DomNode } from '../contracts/render.js';
import type { ReviewEvidencePort, Thread } from '../contracts/review.js';
import { captureCoversRect, sameScene } from '../contracts/review-geometry.js';
import { inspectAnchorRender } from './anchors.js';

export async function provesNodeRemoval(evidence: ReviewEvidencePort, workingCopyId: string, thread: Thread, capture: CaptureRef): Promise<boolean> {
  const { target, observed } = thread;
  if (!observed.renderId || target.kind !== 'node' || !target.nodeId || capture.contentRevision === observed.contentRevision ||
    !sameScene(capture, observed)) return false;

  let before;
  try {
    before = await evidence.getRender(observed.renderId);
  } catch (error) {
    if (error instanceof DesignError && error.code === 'render_not_found') return false;
    throw error;
  }
  if (before.status !== 'ready' || before.workingCopyId !== workingCopyId || before.projectId !== thread.projectId ||
    before.contentRevision !== observed.contentRevision || before.artboardId !== target.artboardId ||
    !sameScene(before, observed)) return false;

  const after = await evidence.getRender(capture.renderId);
  const inspection = await inspectAnchorRender(evidence, after, { scroll: observed.scroll });
  const matches = (node: DomNode) => node.nodeId === target.nodeId &&
    (target.instanceId === undefined || node.instanceId === target.instanceId);
  if (inspection.nodes.some(matches) || inspection.truncated !== false) return false;

  const previous = await inspectAnchorRender(evidence, before, {
    nodeId: target.nodeId, instanceId: target.instanceId, scroll: observed.scroll,
  });
  const originals = previous.nodes.filter(matches);
  const original = originals.length === 1 ? originals[0] : undefined;
  if (!original || original.instanceId !== target.instanceId) return false;

  return captureCoversRect(capture, original.rect) ||
    (inspection.documentSize !== undefined &&
      captureCoversRect(capture, { x: 0, y: 0, ...inspection.documentSize }));
}
