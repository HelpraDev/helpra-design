import type { Locator } from '@playwright/test';

const poolCountText = '.header-comment-control .comment-pool-segment > button > span';
const deliveryStatusText = '.canvas-thread-popup .thread-primary-message .comment-delivery-status > small[role="status"]';
export const deliveredText = 'Отправлено · Orca';

type Mode = 'Сохранить' | 'В пул' | 'Отправить';
type Timing = { elapsedMs: number; startedAt: number; poolMs?: number; sendMs?: number };

export async function measureSubmit(form: Locator, mode: Mode): Promise<Timing> {
  const indicator = mode === 'В пул' ? { selector: poolCountText, text: '1' }
    : mode === 'Отправить' ? { selector: deliveryStatusText, text: deliveredText } : undefined;
  const read = await form.locator('form').evaluateHandle((form, { mode, indicator }) => {
    function visibleIndicator(): boolean {
      if (!indicator) return false;
      const element = document.querySelector(indicator.selector);
      if (!element?.isConnected || element.textContent?.trim() !== indicator.text ||
        !element.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return false;

      const bounds = element.getBoundingClientRect();
      let left = Math.max(0, bounds.left), right = Math.min(innerWidth, bounds.right);
      let top = Math.max(0, bounds.top), bottom = Math.min(innerHeight, bounds.bottom);
      // The pool button has a fixed width inside a segment that opens from zero width.
      for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        const { overflowX, overflowY } = getComputedStyle(parent);
        if (overflowX === 'visible' && overflowY === 'visible') continue;
        const borderBox = parent.getBoundingClientRect();
        if (overflowX !== 'visible') {
          const clipLeft = borderBox.left + parent.clientLeft;
          left = Math.max(left, clipLeft);
          right = Math.min(right, clipLeft + parent.clientWidth);
        }
        if (overflowY !== 'visible') {
          const clipTop = borderBox.top + parent.clientTop;
          top = Math.max(top, clipTop);
          bottom = Math.min(bottom, clipTop + parent.clientHeight);
        }
      }
      return right > left && bottom > top;
    }

    const timing = new Promise<Timing>((resolve, reject) => {
      form.addEventListener('submit', () => {
        const start = performance.now();
        let closedMs: number | undefined;
        let visibleMs: number | undefined;
        function sample() {
          const elapsed = Math.round(performance.now() - start);
          if (!form.isConnected) closedMs ??= elapsed;
          if (visibleMs === undefined && visibleIndicator()) visibleMs = elapsed;
          if (closedMs !== undefined && (!indicator || visibleMs !== undefined)) {
            resolve({
              elapsedMs: closedMs, startedAt: performance.timeOrigin + start,
              poolMs: mode === 'В пул' ? visibleMs : undefined,
              sendMs: mode === 'Отправить' ? visibleMs : undefined,
            });
          } else if (elapsed >= 5000) {
            reject(new Error('The comment form did not close or its delivery indicator stayed hidden.'));
          } else {
            requestAnimationFrame(sample);
          }
        }
        requestAnimationFrame(sample);
      }, { once: true });
    });
    return { timing };
  }, { mode, indicator });
  try {
    await form.getByRole('button', { name: mode, exact: true }).click();
    return await read.evaluate(item => item.timing);
  } finally {
    await read.dispose();
  }
}
