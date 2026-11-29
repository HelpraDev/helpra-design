import { describe, expect, it } from 'vitest';
import type { Artboard, Page } from '../../src/contracts/project.js';
import type { Anchor, Thread } from '../../src/contracts/review.js';
import { computeSmartSnap } from '../../src/ui/smartGuides.js';
import { commentFallbackPinGeometry, type CommentGeometry } from '../../src/ui/commentGeometry.js';
import { optimisticCommentEntry } from '../../src/ui/commentState.js';
import { node, render } from '../review/fixture.js';

describe('2D Smart Guides snapping (X + Y)', () => {
  const siblings = [
    { x: 100, y: 100, width: 400, height: 300 },
    { x: 600, y: 100, width: 400, height: 300 },
  ];

  it('snaps simultaneously to vertical edge/center and horizontal edge', () => {
    const result = computeSmartSnap(
      { x: 106, y: 468, width: 400, height: 300 },
      siblings,
      { zoom: 1 },
    );
    expect(result.x).toBe(100);
    expect(result.y).toBe(464); // 100 + 300 + default vertical gap 64
    expect(result.lines.some((line) => line.axis === 'x' && line.position === 100)).toBe(true);
    expect(result.gaps.some((gap) => gap.axis === 'y' && gap.distance === 64)).toBe(true);
  });

  it('detects equal horizontal gap across existing row siblings', () => {
    // Siblings have 100px gap (100+400=500 -> 600). Dragging near x=1096 snaps to 1100 (100px gap)
    const result = computeSmartSnap(
      { x: 1096, y: 105, width: 400, height: 300 },
      siblings,
      { zoom: 1 },
    );
    expect(result.x).toBe(1100);
    expect(result.y).toBe(100);
    expect(result.gaps.some((gap) => gap.axis === 'x' && gap.distance === 100)).toBe(true);
    expect(result.lines.some((line) => line.axis === 'y' && line.position === 100)).toBe(true);
  });

  it('supports Shift axis lock and Alt/Cmd bypass', () => {
    const locked = computeSmartSnap(
      { x: 250, y: 130, width: 400, height: 300 },
      siblings,
      { zoom: 1, lockAxisOrigin: { x: 100, y: 100 }, bypass: true },
    );
    expect(locked.y).toBe(100);
    expect(locked.x).toBe(250);
    expect(locked.lines).toEqual([]);
  });

  it('falls back to 8px grid on an empty canvas', () => {
    const result = computeSmartSnap({ x: 123, y: 205, width: 400, height: 300 }, [], { zoom: 1 });
    expect(result.x).toBe(120);
    expect(result.y).toBe(208);
  });
});

describe('commentFallbackPinGeometry (never falls back to top-right corner)', () => {
  const record = render();
  const { artboardId, projectId, workingCopyId, contentRevision, renderId, viewport } = record;
  const artboard: Artboard = {
    schemaVersion: 1, id: artboardId, pageId: 'page_one', name: 'Frame', order: 0,
    position: { x: 200, y: 100 }, viewport, theme: 'dark',
    entrypoint: { kind: 'html', path: 'src/index.html' }, scenario: { id: 'default' },
  };
  const page: Page = {
    schemaVersion: 1, id: artboard.pageId, canvasId: 'canvas_one', name: 'Page',
    order: 0, artboardPaths: [],
  };
  const baseGeometry: CommentGeometry = {
    project: {
      projectId, workingCopyId, contentRevision, diagnostics: [],
      manifest: {
        schemaVersion: 1, projectId, name: 'Project', designSystem: 'design-system/system.json',
        components: 'components', canvases: [], sourceRoots: ['src'], assetRoots: [],
      },
    },
    camera: { x: 0, y: 0, zoom: 1 },
    scene: {
      canvasId: page.canvasId, frames: [{ artboard, page, position: artboard.position }],
      groups: [], bounds: null,
    },
    records: new Map([[artboardId, { status: 'ready', record }]]),
    contexts: new Map(),
  };

  function makeItem(target: Anchor) {
    const thread: Thread = {
      schemaVersion: 1, id: 'thread_fallback', projectId, target, threadVersion: 1,
      status: 'open', changeScope: { kind: 'artboard', artboardId }, messages: [],
      createdAt: record.createdAt, updatedAt: record.createdAt,
      observed: { contentRevision, renderId, viewport, scroll: { x: 0, y: 0 }, theme: 'dark', scenario: 'default' },
    };
    return optimisticCommentEntry(thread);
  }

  it('uses saved relativePoint when preview context is not ready (scenario unconfirmed)', () => {
    const item = makeItem({
      kind: 'node', projectId, artboardId, nodeId: 'missing-node',
      hints: { relativePoint: { x: 320, y: 240 } },
    });
    const fallback = commentFallbackPinGeometry(item, baseGeometry);
    // Artboard is at (200, 100) at zoom 1 -> pin MUST be at (520, 340), NOT top-right corner (200 + viewport.width, 100)
    expect(fallback?.point).toEqual({ x: 520, y: 340 });
  });

  it('stays hidden when live preview IS ready and resolved node is scrolled offscreen', () => {
    const offscreenNode = { ...node('title'), rect: { x: 10, y: 1200, width: 200, height: 50 } };
    const item = makeItem({
      kind: 'node', projectId, artboardId, nodeId: 'title',
      rect: offscreenNode.rect,
      hints: { relativePoint: { x: 50, y: 1220 } },
    });
    const fallback = commentFallbackPinGeometry(item, {
      ...baseGeometry,
      contexts: new Map([[renderId, { record, nodes: [offscreenNode], scroll: { x: 0, y: 0 } }]]),
    });
    expect(fallback).toBeNull();
  });
});
