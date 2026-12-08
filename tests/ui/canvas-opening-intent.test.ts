import { afterEach, expect, test, vi } from 'vitest';
import { initialCanvasView, resolveOpeningCanvas, setCanvasPageQuery } from '../../src/ui/canvasNavigation.js';

afterEach(() => vi.unstubAllGlobals());

test.each([
  ['&canvasId=canvas&pageId=current', true, { pageId: 'current', allPages: false, restore: false }],
  ['&canvasId=canvas&pageId=current&allPages=1', true, { pageId: 'current', allPages: false, restore: false }],
  ['&canvasId=canvas&pageId=current&allPages=1&artboardId=other', true,
    { pageId: 'current', artboardId: 'other', allPages: false, restore: false }],
  ['&canvasId=canvas&artboardId=board', true, { artboardId: 'board', allPages: false, restore: false }],
  ['&artboardId=board&allPages=1', false, { artboardId: 'board', allPages: true, restore: false }],
  ['&canvasId=canvas', true, { allPages: true, restore: true }],
  ['', false, { canvasId: 'canvas', allPages: true, restore: false }],
])('restores saved All pages on reload according to the URL (%s)', (query, hasHistoryState, expected) => {
  const search = '?workingCopyId=copy' + query;
  const href = 'https://example.test/' + search;
  vi.stubGlobal('location', { href, search });
  vi.stubGlobal('history', { state: hasHistoryState ? { helpraDesignUrl: href } : null });
  vi.stubGlobal('performance', { getEntriesByType: () => [{ type: 'reload' }] });
  const saved = { camera: { x: 100, y: 100, zoom: 1 }, selectedIds: ['canvas'], pageId: '*' };
  expect(initialCanvasView(saved)).toMatchObject(expected);
});

test.each([
  ['reload', true, true, true],
  ['reload', true, false, false],
  ['navigate', false, false, false],
  ['reload', false, false, false],
] as const)('requires explicit All pages to restore its camera on a matching artboard reload (%s, own %s, explicit %s)',
  (type, ownUrl, explicitAllPages, restore) => {
    const location = new URL('https://example.test/?workingCopyId=copy&canvasId=canvas&artboardId=board');
    if (explicitAllPages) setCanvasPageQuery(location.searchParams, '*');
    vi.stubGlobal('location', location);
    vi.stubGlobal('history', { state: ownUrl ? { helpraDesignUrl: location.href } : null });
    vi.stubGlobal('performance', { getEntriesByType: () => [{ type }] });
    const saved = { camera: { x: 140, y: -80, zoom: 0.65 }, selectedIds: ['board', 'canvas'], pageId: '*' };
    const view = initialCanvasView(saved);
    expect(view).toMatchObject({ artboardId: 'board', allPages: restore, restore });
    if (restore) {
      const target = { canvasId: 'canvas', pageId: 'board-page', artboardId: 'board' };
      expect(resolveOpeningCanvas({ canvases: [], pages: [], artboards: [] }, target, view, true))
        .toEqual({ selection: target, focus: false });
    }
  });
