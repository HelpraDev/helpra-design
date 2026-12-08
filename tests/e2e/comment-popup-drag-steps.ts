import type { Locator } from '@playwright/test';

export const commentPopupHandle = (card: Locator) => card.locator('[data-comment-drag-handle]');

export async function popupBounds(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error('Missing visible popup bounds');
  return box;
}

export async function pressCommentPopupHandle(card: Locator) {
  const header = commentPopupHandle(card);
  const position = await header.evaluate(header => {
    const { x, y, width, height } = header.getBoundingClientRect();
    const center = Math.floor(x + width / 2);
    for (let distance = 0; distance < width / 2; distance += 2) {
      for (const clientX of [center + distance, center - distance]) {
        const clientY = Math.floor(y + height / 2);
        if (document.elementFromPoint(clientX, clientY) === header) return { x: clientX - x, y: clientY - y };
      }
    }
    throw new Error('No unoccupied drag area in the popup header');
  });
  // Wait for the same actionability checks as other pointer actions when the header moves after a resize.
  await header.hover({ position });
  const { x, y } = await popupBounds(header);
  await card.page().mouse.down();
  return { x: x + position.x, y: y + position.y };
}

export async function dragCommentPopup(card: Locator, destination: (x: number, y: number) => { x: number; y: number },
  during?: () => Promise<void>) {
  const start = await pressCommentPopupHandle(card);
  const end = destination(start.x, start.y);
  const { mouse } = card.page();
  try {
    await mouse.move(end.x, end.y, { steps: 5 });
    await during?.();
  } finally {
    await mouse.up();
  }
}

export async function moveCommentPopupLeft(card: Locator) {
  const before = await popupBounds(card);
  await dragCommentPopup(card, (x, y) => ({ x: x - 104, y }));
  const after = await popupBounds(card);
  return after.x - before.x;
}
