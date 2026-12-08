import { describe, expect, it } from 'vitest';
import { clampCommentPopupOffset, commentDragHandle, commentPopupOffset, drawingPopupViewport, type PopupOffset } from '../../src/ui/commentPopupDrag.js';

const viewport = { width: 800, height: 600 };
const popup = { x: 250, y: 200, width: 360, height: 220 };
const zero: PopupOffset = { dx: 0, dy: 0 };

describe('comment popup drag', () => {
  it('moves within the viewport and clamps at every edge', () => {
    expect(clampCommentPopupOffset(zero, popup, viewport)).toEqual(zero);
    expect(clampCommentPopupOffset({ dx: 50, dy: -40 }, popup, viewport)).toEqual({ dx: 50, dy: -40 });
    expect(clampCommentPopupOffset({ dx: -800, dy: -600 }, popup, viewport)).toEqual({ dx: -234, dy: -128 });
    expect(clampCommentPopupOffset({ dx: 800, dy: 600 }, popup, viewport)).toEqual({ dx: 174, dy: 164 });
  });

  it('uses current card and viewport sizes without changing the stored offset', () => {
    const offset = { dx: 120, dy: 100 };
    expect(clampCommentPopupOffset(offset, popup, viewport)).toEqual(offset);
    expect(clampCommentPopupOffset(offset, { ...popup, height: 350 }, { width: 700, height: 580 }))
      .toEqual({ dx: 74, dy: 14 });
    expect(clampCommentPopupOffset(offset, popup, viewport)).toEqual(offset);
  });

  it('keeps the drawing toolbar clearance when the card grows into a discussion', () => {
    const bounds = { width: 1440, height: 1000 };
    const drawing = drawingPopupViewport(bounds, 48, 940);
    const card = { x: 536, y: 680, width: 368, height: 248 };
    expect(clampCommentPopupOffset(zero, card, drawing)).toEqual(zero);
    expect(clampCommentPopupOffset(zero, { ...card, height: 432 }, drawing)).toEqual({ dx: 0, dy: -184 });
    const short = drawingPopupViewport({ width: 440, height: 260 }, 48, 163);
    expect(short).toMatchObject({ top: 72, bottom: 151 });
    const tight = drawingPopupViewport({ width: 480, height: 180 }, 48, 124);
    expect(tight).toMatchObject({ top: 48, bottom: 112 });
  });

  it('leaves the drawing discussion usable when a toast lifts the toolbar in a short window', () => {
    const short = { width: 480, height: 180 };
    const normal = drawingPopupViewport(short, 48, 122);
    const lifted = drawingPopupViewport(short, 48, 36);
    expect(normal).toMatchObject({ top: 48, bottom: 110 });
    expect(lifted).toMatchObject({ top: 48, bottom: 108 });
    for (const contentHeight of [240, 390]) {
      const height = Math.min(contentHeight, lifted.bottom - lifted.top);
      expect(height).toBe(60);
      expect(clampCommentPopupOffset(zero, { x: 56, y: 48, width: 368, height }, lifted)).toEqual(zero);
    }
  });

  it('keeps the header accessible if the measured card temporarily exceeds the viewport', () => {
    expect(clampCommentPopupOffset(zero, popup, { width: 300, height: 180 })).toEqual({ dx: -234, dy: -184 });
  });

  it('retains the offset throughout the open card and resets it on a new card', () => {
    const offset = { dx: -80, dy: 30 };
    const composer = { key: 'draft', offset };
    expect(commentPopupOffset(composer, 'draft')).toBe(composer);
    expect(commentPopupOffset(composer, 'new-draft')).toEqual({ key: 'new-draft', offset: zero });
    expect(commentPopupOffset(undefined, 'reopened-thread').offset).toEqual(zero);
  });

  it('allows primary pointer gestures on the header and gives controls and text priority', () => {
    const header = { id: 'header' };
    const control = { id: 'control' };
    const target = (match?: string, inHeader = true) => ({
      closest: (selector: string) => selector === '[data-comment-drag-handle]'
        ? (inHeader ? header : null) : (match && selector.split(', ').includes(match) ? control : null),
    });
    expect(commentDragHandle(target(), 0)).toBe(header);
    expect(commentDragHandle(target(), 2)).toBeNull();
    expect(commentDragHandle(target(undefined, false), 0)).toBeNull();
    for (const interactive of ['button', 'a', 'input', 'textarea', 'select', '[role="button"]',
      '[role="menuitem"]', '[contenteditable="true"]', '[data-no-drag]']) {
      expect(commentDragHandle(target(interactive), 0), interactive).toBeNull();
    }
  });
});
