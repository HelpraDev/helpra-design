import type { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import type { artboardPlacementSchema } from '../contracts/artboard-appearance.js';
import type { Artboard } from '../contracts/project.js';

export type Placement = z.infer<typeof artboardPlacementSchema>;
type Position = Artboard['position'];

export function placeArtboard(boards: readonly Artboard[], size: Artboard['viewport'], placement: Placement): Position {
  const { width, height } = size;
  const intersects = (x: number, y: number) => boards.find(board =>
    x < board.position.x + board.viewport.width && x + width > board.position.x
    && y < board.position.y + board.viewport.height && y + height > board.position.y);
  if (placement.mode === 'exact') {
    const snap = placement.snapToGridPx;
    let x = snap ? Math.round(placement.x / snap) * snap : placement.x;
    let y = snap ? Math.round(placement.y / snap) * snap : placement.y;
    const step = snap ? Math.ceil(32 / snap) * snap : 32;
    if (placement.avoidOverlap) {
      for (let attempt = 0; intersects(x, y); attempt++) {
        if (attempt === 4096) throw new DesignError('invalid_input', 'No free placement near these coordinates');
        x += step;
        y += step;
      }
    }
    return { x, y };
  }
  const { position, relativeToArtboardId, align, avoidOverlap } = placement;
  const anchor = relativeToArtboardId
    ? boards.find(board => board.id === relativeToArtboardId)
    : [...boards].sort((a, b) => a.order - b.order).at(-1);
  if (!anchor) {
    if (relativeToArtboardId) throw new DesignError('missing_reference', 'Placement anchor is outside the target page');
    return { x: 0, y: 0 };
  }
  const vertical = position === 'above' || position === 'below';
  const backwards = position === 'left' || position === 'above';
  const gap = placement.gapPx ?? (vertical ? 160 : 120);
  const offset = align === 'start' ? 0 : align === 'center' ? 0.5 : 1;
  let x = vertical ? anchor.position.x + (anchor.viewport.width - width) * offset
    : backwards ? anchor.position.x - width - gap : anchor.position.x + anchor.viewport.width + gap;
  let y = vertical ? backwards ? anchor.position.y - height - gap : anchor.position.y + anchor.viewport.height + gap
    : anchor.position.y + (anchor.viewport.height - height) * offset;
  if (position === 'after_pair' || position === 'row_end') {
    const row = boards.filter(board => board.position.y === anchor.position.y);
    const pair = row.filter(board => board.name === anchor.name && board.theme !== anchor.theme);
    const after = position === 'after_pair' ? pair : row;
    x = Math.max(x, ...after.map(board => board.position.x + board.viewport.width + gap));
  }
  let hit = avoidOverlap ? intersects(x, y) : undefined;
  for (let attempt = 0; hit; attempt++, hit = intersects(x, y)) {
    if (attempt >= boards.length) throw new DesignError('invalid_input', 'No free relative placement at these coordinates');
    if (vertical) y = backwards ? hit.position.y - height - gap : hit.position.y + hit.viewport.height + gap;
    else x = backwards ? hit.position.x - width - gap : hit.position.x + hit.viewport.width + gap;
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new DesignError('invalid_input', 'Placement is outside finite coordinates');
  }
  return { x, y };
}
