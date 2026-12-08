import { describe, expect, it } from 'vitest';
import { groupLayout, marqueeMembers, rectBetween } from '../../src/ui/artboardSelectionGeometry.js';
import type { SceneFrame } from '../../src/ui/scene.js';

function frame(id: string, x: number, y: number): SceneFrame {
  return { position: { x, y }, page: { schemaVersion: 1, id: 'page', canvasId: 'canvas', name: 'Page', order: 0, artboardPaths: [] },
    artboard: { schemaVersion: 1, id, name: id, pageId: 'page', order: 0, position: { x, y }, viewport: { width: 100, height: 60 },
      theme: 'light', scenario: { id: 'default' }, entrypoint: { kind: 'html', path: 'src/index.html' } } };
}

describe('canvas artboard selection geometry', () => {
  const frames = [frame('one', 10, 20), frame('two', 150, 75), frame('three', 400, 200)];

  it('normalizes reverse gestures and includes partially intersecting boards', () => {
    const rect = rectBetween({ x: 180, y: 97 }, { x: 95, y: 30 });
    expect(rect).toEqual({ x: 95, y: 30, width: 85, height: 67 });
    expect([...marqueeMembers(rect, frames)]).toEqual(['one', 'two']);
    expect([...marqueeMembers(rect, frames, ['three', 'one'])]).toEqual(['three', 'one', 'two']);
  });

  it('captures relative positions and the enclosing dimensions for a group', () => {
    expect(groupLayout(frames.slice(0, 2))).toEqual({ x: 10, y: 20, width: 240, height: 115,
      members: [{ artboardId: 'one', x: 0, y: 0, width: 100, height: 60 },
        { artboardId: 'two', x: 140, y: 55, width: 100, height: 60 }] });
  });
});
