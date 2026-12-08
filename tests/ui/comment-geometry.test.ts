import { describe, expect, it } from 'vitest';
import type { Artboard, Page } from '../../src/contracts/project.js';
import type { Anchor, DrawingGeometry, Thread } from '../../src/contracts/review.js';
import {
  commentAnchorGeometry,
  commentFallbackPinGeometry,
  commentLiveArtboardPin,
  commentThreadGeometry,
  commentVerifiedLivePin,
  type CommentGeometry,
} from '../../src/ui/commentGeometry.js';
import { optimisticCommentEntry } from '../../src/ui/commentState.js';
import { commentMarkerNodes, markerNodeKey, PreviewMarkerRects } from '../../src/ui/previewMarkerRects.js';
import type { Comments } from '../../src/ui/models.js';
import { node, render } from '../review/fixture.js';

const record = render();
const { artboardId, projectId, workingCopyId, contentRevision, renderId, viewport } = record;
const artboard: Artboard = {
  schemaVersion: 1, id: artboardId, pageId: 'page_one', name: 'Frame', order: 0,
  position: { x: 400, y: -60 }, viewport, theme: 'light',
  entrypoint: { kind: 'html', path: 'src/index.html' }, scenario: { id: 'default' },
};
const page: Page = {
  schemaVersion: 1, id: artboard.pageId, canvasId: 'canvas_one', name: 'Page',
  order: 0, artboardPaths: [],
};
const rect = { x: 10, y: 620, width: 260, height: 90 };
const domNode = { ...node('title'), rect };
const anchor: Anchor = { kind: 'node', projectId, artboardId, nodeId: 'title', rect };
const scroll = { x: 5, y: 580 };
const geometry: CommentGeometry = {
  project: {
    projectId, workingCopyId, contentRevision, diagnostics: [],
    manifest: {
      schemaVersion: 1, projectId, name: 'Project', designSystem: 'design-system/system.json',
      components: 'components', canvases: [], sourceRoots: ['src'], assetRoots: [],
    },
  },
  camera: { x: -30, y: 100, zoom: 0.5 },
  scene: {
    canvasId: page.canvasId, frames: [{ artboard, page, position: artboard.position }],
    groups: [], bounds: null,
  },
  records: new Map([[artboardId, { status: 'ready', record }]]),
  contexts: new Map([[renderId, { record, nodes: [domNode], scroll }]]),
};

function discussion(target: Anchor, drawingGeometry?: DrawingGeometry) {
  const thread: Thread = {
    schemaVersion: 1, id: 'thread_one', projectId, target, threadVersion: 1,
    status: 'open', changeScope: { kind: 'artboard', artboardId }, messages: [],
    createdAt: record.createdAt, updatedAt: record.createdAt,
    observed: { contentRevision, renderId, viewport, scroll, theme: 'light', scenario: 'default' },
    drawingGeometry,
  };
  const item = optimisticCommentEntry(thread);
  const comments: Comments = {
    projectId, workingCopyId, contentRevision, threads: [item],
    coverage: { complete: true, known: 1, unknown: 0, warnings: [] }, warnings: [],
  };
  return { item, comments };
}

describe('comment pin geometry', () => {
  it('requests geometry once per visible authored anchor and ignores superseded replies', () => {
    const catalog = discussion(anchor).comments;
    const repeat = discussion({ ...anchor, instanceId: 'row-two' }).item;
    const region = discussion({ ...anchor, kind: 'region' }).item;
    catalog.threads.push(catalog.threads[0]!, repeat, region);
    expect(commentMarkerNodes(catalog, false, '', null).size).toBe(0);
    const targets = commentMarkerNodes(catalog, true, '', null).get(artboardId);
    expect(targets?.size).toBe(2);
    const markers = new PreviewMarkerRects();
    markers.configure(targets);
    const ids: string[] = [];
    markers.refresh(id => ids.push(id));
    markers.refresh(id => ids.push(id));
    expect(ids).toHaveLength(4);
    expect(markers.accept(ids[0]!, rect)).toBe(false);
    expect(markers.accept(ids[2]!, rect)).toBe(true);
    expect(markers.rects.get(markerNodeKey(anchor))).toEqual(rect);
    markers.resetDocument();
    expect(markers.accept(ids[3]!, rect)).toBe(false);
    expect(markers.rects.size).toBe(0);
  });
  it.each([
    { x: 66.5, y: 641.25, screen: { x: 200.75, y: 100.625 } },
    { x: 241.25, y: 689.5, screen: { x: 288.125, y: 124.75 } },
  ])('projects the exact click ($x, $y) inside the same node', ({ x, y, screen }) => {
    const target = { ...anchor, hints: { relativePoint: { x, y } } };
    const { item, comments } = discussion(target);
    expect(commentAnchorGeometry(target, geometry, renderId)?.point).toEqual(screen);
    expect(commentThreadGeometry(item, comments, geometry)?.point).toEqual(screen);
    expect(commentVerifiedLivePin(item, geometry.records, geometry.contexts)?.point)
      .toEqual({ x: x - scroll.x, y: y - scroll.y });
    expect(commentLiveArtboardPin(item, geometry.records, new Map())?.point).toEqual({ x, y });
  });

  it('keeps a region pin at the gesture start and clips its outline independently', () => {
    const target: Anchor = {
      ...anchor, kind: 'region', rect: { x: 0, y: 570, width: 65, height: 85 },
      hints: { relativePoint: { x: 65, y: 655 } },
    };
    const { item, comments } = discussion(target);
    expect(commentThreadGeometry(item, comments, geometry)).toEqual({
      point: { x: 200, y: 107.5 },
      outline: { left: 170, top: 70, width: 30, height: 37.5 },
    });
  });

  it('hides an offscreen pin and keeps the corner fallback for older anchors', () => {
    const original = { ...rect, y: 550 };
    const contexts = new Map([[renderId, { record, nodes: [{ ...domNode, rect: original }], scroll }]]);
    expect(commentAnchorGeometry({ ...anchor, rect: original, hints: { relativePoint: { x: 40, y: 579 } } },
      { ...geometry, contexts })).toBeNull();
    expect(commentAnchorGeometry(anchor, geometry)?.point).toEqual({ x: 302.5, y: 90 });
    expect(commentAnchorGeometry(anchor, geometry, 'stale_render')).toBeNull();
  });

  it('projects the click onto a node that has moved in the live preview since resolution', () => {
    const live = { ...rect, x: 60, y: 640, width: 520 };
    const contexts = new Map([[renderId, { record, nodes: [{ ...domNode, rect: live }], scroll }]]);
    const target = { ...anchor, hints: { relativePoint: { x: 75, y: 650 } } };
    const { item, comments } = discussion(target);
    expect(commentThreadGeometry(item, comments, { ...geometry, contexts })?.point).toEqual({ x: 262.5, y: 115 });
    expect(commentVerifiedLivePin(item, geometry.records, contexts)).toMatchObject({
      point: { x: 185, y: 90 },
      documentPoint: { x: 190, y: 670 },
    });
  });

  it('does not treat a retained card as having verified geometry', () => {
    const { item, comments } = discussion(anchor);
    const retained = { ...item, anchorPending: true };
    expect(commentThreadGeometry(retained, comments, geometry)).toBeNull();
    expect(commentVerifiedLivePin(retained, geometry.records, geometry.contexts)).toBeUndefined();
    expect(commentVerifiedLivePin(item, geometry.records, geometry.contexts)).toBeDefined();
  });

  it.each([
    { geometry: 'a saved rect', relativePoint: undefined },
    { geometry: 'a saved rect and click point', relativePoint: { x: 66.5, y: 641.25 } },
  ])('hides a missing node pin with $geometry', ({ relativePoint }) => {
    const target = { ...anchor, nodeId: 'former-title', hints: relativePoint ? { relativePoint } : undefined };
    const { item, comments } = discussion(target);
    const missing = { ...item, anchorStatus: { ...item.anchorStatus, status: 'missing' as const } };
    expect(commentThreadGeometry(missing, comments, geometry)).toBeNull();
    expect(commentFallbackPinGeometry(missing, geometry)).toBeNull();
    expect(commentFallbackPinGeometry({ ...missing, anchorPending: true }, geometry)).toEqual(commentFallbackPinGeometry(item, geometry));
    expect(commentFallbackPinGeometry(item, geometry)).not.toBeNull();
  });

  it('keeps the saved point for a region whose live geometry is missing', () => {
    const target: Anchor = { ...anchor, kind: 'region', hints: { relativePoint: { x: 66.5, y: 641.25 } } };
    const { item } = discussion(target);
    const missing = { ...item, anchorStatus: { ...item.anchorStatus, status: 'missing' as const } };
    expect(commentFallbackPinGeometry(missing, geometry)?.point).toEqual({ x: 200.75, y: 100.625 });
  });

  it('centers the artboard for a confirmed missing node when there is no preview context', () => {
    const relativePoint = { x: 66.5, y: 641.25 };
    const target = { ...anchor, nodeId: 'former-title', hints: { relativePoint } };
    const { item } = discussion(target);
    const missing = { ...item, anchorStatus: { ...item.anchorStatus, status: 'missing' as const } };
    const contexts: CommentGeometry['contexts'] = new Map();
    expect(commentLiveArtboardPin(missing, geometry.records, contexts)).toBeNull();
    expect(commentLiveArtboardPin({ ...missing, anchorPending: true }, geometry.records, contexts)?.point).toEqual(relativePoint);

    const { item: region } = discussion({ ...target, kind: 'region' });
    const missingRegion = { ...region, anchorStatus: { ...region.anchorStatus, status: 'missing' as const } };
    expect(commentLiveArtboardPin(missingRegion, geometry.records, contexts)?.point).toEqual(relativePoint);
    const { item: point } = discussion({ ...target, rect: undefined });
    expect(commentLiveArtboardPin(point, geometry.records, contexts)?.point).toEqual(relativePoint);
  });

  it('renders and centers a drawing pin in the same frame pixels as its strokes', () => {
    const bounds = { x: 25, y: 40, width: 100, height: 130 };
    const pin = { artboardId, x: 100, y: 80 };
    const drawing: DrawingGeometry = {
      schemaVersion: 1, coordSpace: 'artboard-px', pin, bounds,
      layers: [{ artboardId, viewport, strokes: [{
        id: 'stroke_one', colorToken: 'copper', strokeWidth: 3, points: [{ x: 30, y: 60 }, { x: 100, y: 80 }],
      }] }],
    };
    const { item, comments } = discussion({ ...anchor, kind: 'region', rect: bounds }, drawing);
    expect(commentThreadGeometry(item, comments, geometry)?.point).toEqual({ x: 220, y: 110 });
    expect(commentVerifiedLivePin(item, geometry.records, geometry.contexts)?.point).toEqual({ x: 100, y: 80 });
    expect(commentLiveArtboardPin(item, geometry.records, new Map())?.point).toEqual({ x: 100, y: 80 });
  });
});
