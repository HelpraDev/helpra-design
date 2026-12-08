import { afterEach, expect, test, vi } from 'vitest';
import { initialCanvasView, navigationPageProgress, resolveCanvasNavigation, resolveOpeningCanvas } from '../../src/ui/canvasNavigation.js';
import { topologySchema } from '../../src/ui/models.js';
import { projectSelection } from '../../src/ui/projectSelection.js';

afterEach(() => vi.unstubAllGlobals());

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

test.each([
  { scenario: 'still on the linked page', linkedArtboard: 'first', expectedPage: 'one', expectedArtboard: 'first' },
  { scenario: 'moved to another page', linkedArtboard: 'last', expectedPage: 'two', expectedArtboard: 'last' },
  { scenario: 'deleted', linkedArtboard: 'deleted', expectedPage: 'one', expectedArtboard: 'second-pending' },
])('opens a copied link when the board is $scenario', ({ linkedArtboard, expectedPage, expectedArtboard }) => {
  const query = new URLSearchParams({ workingCopyId: 'copy', canvasId, pageId: 'one', artboardId: linkedArtboard });
  vi.stubGlobal('location', new URL('https://example.test/?' + query));
  vi.stubGlobal('performance', { getEntriesByType: () => [{ type: 'navigate' }] });
  const view = initialCanvasView(undefined);
  const target = projectSelection(topology, view, undefined, true);
  if (!target) throw new Error('Missing opening target');
  expect(resolveOpeningCanvas(topology, target, view, true)).toEqual({
    selection: { canvasId, pageId: expectedPage, artboardId: expectedArtboard }, focus: true,
  });
});

test('pages with no pending approvals use the first board or no target for an empty page', () => {
  expect(resolveCanvasNavigation(topology, { canvasId, pageId: 'two' }).artboardId).toBe('earliest');
  expect(resolveCanvasNavigation(topology, { canvasId, pageId: 'three' }).artboardId).toBe('');
});

test('navigation can confirm an explicitly requested page before the rest of the canvas arrives', () => {
  const target = { canvasId, pageId: 'one', artboardId: 'first' };
  const pages = topology.pages
    .filter(({ value }) => value.id === target.pageId)
    .map(entry => ({ ...entry, value: { ...entry.value, artboardPaths: ['first.json', 'second-pending.json', 'third-pending.json'] } }));
  const partial = { ...topology, pages, artboards: topology.artboards.filter(({ value }) => value.id !== 'second-pending') };
  expect(navigationPageProgress(partial, target, 'one')).toEqual({ loaded: 2, total: 3 });
  expect(navigationPageProgress({ ...partial, artboards: topology.artboards }, target, 'one')).toEqual({ loaded: 3, total: 3 });
  expect(navigationPageProgress({ ...partial, artboards: topology.artboards }, target)).toBeNull();
});
