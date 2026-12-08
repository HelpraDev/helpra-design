export interface PopupOffset {
  dx: number;
  dy: number;
}

interface PopupSize {
  width: number;
  height: number;
}

export interface PopupViewport extends PopupSize {
  top?: number;
  bottom?: number;
}

interface PopupRect extends PopupSize {
  x: number;
  y: number;
}

interface PopupPosition {
  key: string;
  offset: PopupOffset;
}

export const commentPopupMargin = 16;
export const commentPopupTop = 72;
export const originalPopupOffset: PopupOffset = { dx: 0, dy: 0 };

const drawingToolbarGap = 12;
const drawingPopupPreferredMinHeight = 72;
const drawingPopupUsableHeight = 60;
const dragHandle = '[data-comment-drag-handle]';
const dragExcluded = 'button, a, input, textarea, select, [role="button"], [role="menuitem"], [contenteditable="true"], [data-no-drag]';

export function commentDragHandle<Match>(target: { closest(selector: string): Match | null }, button: number): Match | null {
  return button === 0 && !target.closest(dragExcluded) ? target.closest(dragHandle) : null;
}

export function commentPopupOffset(current: PopupPosition | undefined, key: string): PopupPosition {
  return current?.key === key ? current : { key, offset: originalPopupOffset };
}

export function drawingPopupViewport(viewport: PopupSize, headerBottom: number, toolbarTop?: number) {
  const viewportBottom = viewport.height - commentPopupMargin;
  const preferredBottom = toolbarTop === undefined ? viewportBottom : toolbarTop - drawingToolbarGap;
  // Preserve room for the heading and scrollable content if a toast lifts the tools too far.
  const bottom = Math.min(viewportBottom, Math.max(preferredBottom, headerBottom + drawingPopupUsableHeight));
  // Use the gap below the header for more scrollable space in short windows.
  const top = Math.max(headerBottom, Math.min(commentPopupTop, bottom - drawingPopupPreferredMinHeight));
  return { ...viewport, top, bottom };
}

export function clampCommentPopupOffset(offset: PopupOffset, popup: PopupRect, viewport: PopupViewport): PopupOffset {
  const margin = commentPopupMargin;
  const bottom = (viewport.bottom ?? viewport.height - margin) - popup.height;
  const top = Math.min(viewport.top ?? commentPopupTop, Math.max(margin, bottom));
  const x = Math.max(margin, Math.min(popup.x + offset.dx, viewport.width - popup.width - margin));
  const y = Math.max(top, Math.min(popup.y + offset.dy, bottom));
  return { dx: x - popup.x, dy: y - popup.y };
}
