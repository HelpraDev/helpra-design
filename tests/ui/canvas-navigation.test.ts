import { expect, test } from 'vitest';
import { resolveCanvasNavigation } from '../../src/ui/canvasNavigation.js';
import { topologySchema } from '../../src/ui/models.js';

const canvasId = 'canvas-demo';
const topology = topologySchema.parse({
  canvases: [{ path: 'canvas.json', value: { schemaVersion: 1, id: canvasId, name: 'Canvas', order: 0, pagePaths: ['one.json', 'two.json', 'three.json'] } }],
  pages: ['one', 'two', 'three'].map((id, order) => ({
    path: `${id}.json`, value: { schemaVersion: 1, id, name: id, canvasId, order, artboardPaths: [] },
  })),
  artboards: [
    ['first', 'one', 1, false],
    ['second-pending', 'one', 2, true],
    ['third-pending', 'one', 3, true],
    ['last', 'two', 2, false],
    ['earliest', 'two', 0, false],
  ].reverse().map(([id, pageId, order, pending]) => ({
    path: `${id}.json`,
    value: {
      schemaVersion: 1, id, pageId, name: id, order, position: { x: 0, y: 0 }, viewport: { width: 200, height: 100 },
      theme: 'dark', scenario: { id: 'default' }, entrypoint: { kind: 'html', path: 'src/index.html' },
      ...(pending ? { approval: { status: 'pending_approval', updatedBy: 'Reviewer', updatedAt: '2026-11-28T00:00:00Z' } } : {}),
    },
  })),
});

test('explicit target takes precedence over the pending board on either page', () => {
  expect(resolveCanvasNavigation(topology, { canvasId, pageId: 'one', targetArtboardId: 'last' }))
    .toEqual({ canvasId, pageId: 'two', artboardId: 'last' });
});

test('page navigation chooses the first pending approval in page order', () => {
  expect(resolveCanvasNavigation(topology, { canvasId }).artboardId).toBe('second-pending');
});

test('pages with no pending approvals use the first board or no target for an empty page', () => {
  expect(resolveCanvasNavigation(topology, { canvasId, pageId: 'two' }).artboardId).toBe('earliest');
  expect(resolveCanvasNavigation(topology, { canvasId, pageId: 'three' }).artboardId).toBe('');
});
