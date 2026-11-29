import { expect, test } from 'vitest';
import { rankFrameRects } from '../../src/ui/canvas-render-priority.js';

test('restored zoom geometry ranks actual viewport before overscan and ignores a distant selection', () => {
 const frames = [
  { id: 'selected-far', rect: { x: 0, y: -6000, width: 200, height: 100 } },
  { id: 'near', rect: { x: 620, y: 10, width: 200, height: 100 } },
  { id: 'visible', rect: { x: 100, y: 100, width: 200, height: 100 } },
  ...Array.from({ length: 5 }, (_, i) => ({ id: `overscan-${i}`, rect: { x: 630 + i * 10, y: 200, width: 100, height: 100 } })),
 ];
 expect(rankFrameRects(frames, { x: 0, y: 0, width: 600, height: 600 }, 'selected-far')).toMatchObject({ visible: ['visible'] });
 expect(rankFrameRects(frames, { x: 0, y: 0, width: 600, height: 600 }, 'selected-far').near).toHaveLength(2);
 // A narrow workspace (including docked DevTools) changes priority without source changes.
 expect(rankFrameRects(frames, { x: 600, y: 0, width: 350, height: 600 }, 'selected-far').visible).toContain('near');
 expect(rankFrameRects(frames, { x: 600, y: 0, width: 350, height: 600 }, 'selected-far').visible).not.toContain('visible');
});
