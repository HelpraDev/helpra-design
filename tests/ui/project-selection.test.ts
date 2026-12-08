import { describe, expect, it } from 'vitest';
import type { Topology } from '../../src/ui/models.js';
import { projectSelection } from '../../src/ui/projectSelection.js';

const topology: Topology = {
  canvases: [
    {
      path: 'canvases/main/canvas.json',
      value: {
        schemaVersion: 1,
        id: 'canvas-main',
        name: 'Main',
        order: 0,
        pagePaths: ['canvases/main/pages/p1/page.json', 'canvases/main/pages/p2/page.json'],
      },
    },
  ],
  pages: [
    {
      path: 'canvases/main/pages/p1/page.json',
      value: {
        schemaVersion: 1,
        id: 'page-1',
        canvasId: 'canvas-main',
        name: 'Page 1',
        order: 0,
        artboardPaths: ['canvases/main/pages/p1/artboards/a1/artboard.json'],
      },
    },
    {
      path: 'canvases/main/pages/p2/page.json',
      value: {
        schemaVersion: 1,
        id: 'page-2',
        canvasId: 'canvas-main',
        name: 'Page 2',
        order: 1,
        artboardPaths: ['canvases/main/pages/p2/artboards/a2/artboard.json'],
      },
    },
  ],
  artboards: [
    {
      path: 'canvases/main/pages/p1/artboards/a1/artboard.json',
      value: {
        schemaVersion: 1,
        id: 'artboard-1',
        pageId: 'page-1',
        name: 'Board 1',
        order: 0,
        position: { x: 0, y: 0 },
        entrypoint: { kind: 'html', path: 'src/a1.html' },
        viewport: { width: 1440, height: 900 },
        theme: 'dark',
        scenario: { id: 'default' },
      },
    },
    {
      path: 'canvases/main/pages/p2/artboards/a2/artboard.json',
      value: {
        schemaVersion: 1,
        id: 'artboard-2',
        pageId: 'page-2',
        name: 'Board 2',
        order: 0,
        position: { x: 0, y: 0 },
        entrypoint: { kind: 'html', path: 'src/a2.html' },
        viewport: { width: 1440, height: 900 },
        theme: 'dark',
        scenario: { id: 'default' },
      },
    },
  ],
};

describe('projectSelection explicit deselection', () => {
  it('waits for the linked canvas when a partial result only contains a different canvas', () => {
    const selection = { artboardId: '', canvasId: 'canvas-later', pageId: 'page-later' };
    expect(projectSelection(topology, selection, undefined, false)).toBeNull();
    expect(projectSelection(topology, selection, undefined, true)?.canvasId).toBe('canvas-main');
  });

  it('keeps an explicitly deselected page cleared during refresh', () => {
    const resolved = projectSelection(
      topology,
      { artboardId: '', canvasId: 'canvas-main', pageId: 'page-2' },
      undefined,
      true,
    );
    expect(resolved).toEqual({
      artboardId: '',
      canvasId: 'canvas-main',
      pageId: 'page-2',
    });
  });

  it('keeps all-pages canvas deselected when pageId is empty string', () => {
    const resolved = projectSelection(
      topology,
      { artboardId: '', canvasId: 'canvas-main', pageId: '' },
      undefined,
      true,
    );
    expect(resolved).toEqual({
      artboardId: '',
      canvasId: 'canvas-main',
      pageId: '',
    });
  });

  it('falls back to the first artboard on initial load when pageId is undefined', () => {
    const resolved = projectSelection(
      topology,
      { artboardId: '', canvasId: 'canvas-main' },
      undefined,
      true,
    );
    expect(resolved).toEqual({
      artboardId: 'artboard-1',
      canvasId: 'canvas-main',
      pageId: 'page-1',
    });
  });
});
