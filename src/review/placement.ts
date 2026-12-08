import { DesignError, type Rect } from '../contracts/common.js';
import type { RenderRecord } from '../contracts/render.js';
import type { Anchor, CreateThreadInput, ReviewEvidencePort } from '../contracts/review.js';
import { anchorClickPoint, containsPoint, containsRect } from '../contracts/review-geometry.js';
import { inspectAnchorRender } from './anchors.js';

const NODE_EDGE_TOLERANCE = 2;

function matchesInspectedRect(claimed: Rect, inspected: Rect): boolean {
  return Math.abs(claimed.x - inspected.x) <= NODE_EDGE_TOLERANCE &&
    Math.abs(claimed.y - inspected.y) <= NODE_EDGE_TOLERANCE &&
    Math.abs(claimed.x + claimed.width - inspected.x - inspected.width) <= NODE_EDGE_TOLERANCE &&
    Math.abs(claimed.y + claimed.height - inspected.y - inspected.height) <= NODE_EDGE_TOLERANCE &&
    Math.max(claimed.x, inspected.x) < Math.min(claimed.x + claimed.width, inspected.x + inspected.width) &&
    Math.max(claimed.y, inspected.y) < Math.min(claimed.y + claimed.height, inspected.y + inspected.height);
}

export async function observedCommentTarget(input: CreateThreadInput, render: RenderRecord, evidence: ReviewEvidencePort, signal?: AbortSignal): Promise<{ target: Anchor; verifiedNodeRect?: Rect }> {
  const { target, drawingGeometry } = input;
  const inspectionPort = evidence.inspectCommentGeometry ?? evidence.inspectDom;
  const inspect: ReviewEvidencePort['inspectDom'] = request => inspectionPort(request, signal);
  const point = target.hints?.relativePoint;
  const viewport = { x: 0, y: 0, ...render.viewport };
  if (target.kind === 'region') {
    if ((point || input.captureOriginal) && target.rect && !drawingGeometry && !containsRect(viewport, target.rect)) {
      const { documentSize } = await inspectAnchorRender({ inspectDom: inspect }, render);
      if (!documentSize || !containsRect({ x: 0, y: 0, ...documentSize }, target.rect)) {
        throw new DesignError('invalid_input', 'Comment region lies outside the observed document');
      }
    }
    return { target };
  }
  const hasPlacement = Boolean(point || target.rect);
  if (!hasPlacement && target.instanceId !== undefined) return { target };
  const inspection = await inspectAnchorRender({ inspectDom: inspect }, render, {
    nodeId: target.nodeId, instanceId: target.instanceId,
    scroll: input.observed.scroll,
  });
  const matches = inspection.nodes.filter((node) => node.nodeId === target.nodeId &&
    (target.instanceId === undefined || node.instanceId === target.instanceId));
  const node = matches.length === 1 ? matches[0] : undefined;
  const verifiedNodeRect = inspection.truncated !== true ? node?.rect : undefined;
  if (hasPlacement) {
    const document = { x: 0, y: 0, ...inspection.documentSize ?? render.viewport };
    if (input.liveNodeGeometry && node) {
      // Layout zoom can change text metrics in the iframe. The verified render
      // supplies the stored rectangle and the live click supplies its position within it.
      const relativePoint = anchorClickPoint(target, node.rect);
      if (relativePoint && containsPoint(document, relativePoint)) {
        return { target: { ...target, instanceId: node.instanceId, rect: node.rect, hints: { ...target.hints, relativePoint } }, verifiedNodeRect };
      }
      throw new DesignError('invalid_input', 'Comment pin lies outside the observed node or document');
    }
    if (!node || (target.rect && !matchesInspectedRect(target.rect, node.rect)) ||
      (point && (!containsPoint(node.rect, point) || !containsPoint(document, point)))) {
      throw new DesignError('invalid_input', 'Comment pin lies outside the observed node or document');
    }
    return { target: { ...target, instanceId: node.instanceId, rect: target.rect ?? node.rect }, verifiedNodeRect };
  }
  return node ? { target: node.instanceId ? { ...target, instanceId: node.instanceId } : target, verifiedNodeRect } : { target };
}
