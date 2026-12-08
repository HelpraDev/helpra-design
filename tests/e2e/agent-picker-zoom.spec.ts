import { expect, test } from '@playwright/test';
import { buildAgentPickerFixture, loadAgentPickerFixture } from '../fixtures/agent-picker-browser.js';

let fixture: Awaited<ReturnType<typeof buildAgentPickerFixture>>;
test.beforeAll(async () => { fixture = await buildAgentPickerFixture(); });

for (const zoom of [110, 125, 150]) {
  for (const deviceScaleFactor of [1, 1.25, 2, 3]) {
    test(`grouped picker clears the bottom fade at ${zoom}% zoom and DPR ${deviceScaleFactor}`, async ({ browser }, info) => {
      const page = await browser.newPage({ viewport: { width: 800, height: 760 }, deviceScaleFactor, reducedMotion: 'reduce' });
      try {
        await loadAgentPickerFixture(page, fixture);
        await page.addStyleTag({ content: `body { zoom: ${zoom}%; } #grouped { position: fixed; top: 305px; left: 360px; }` });
        await page.locator('#grouped button').click();
        const list = page.getByTestId('agent-target-picker').getByRole('radiogroup');
        await expect(list.getByRole('radio')).toHaveCount(20);
        await expect(list).toHaveAttribute('data-content-below', '');
        const bottom = await list.evaluate(node => {
          const rows = node.firstElementChild;
          if (!rows) throw new Error('Missing intrinsic list content');
          node.scrollTop = 1_000_000;
          const clamped = node.scrollTop;
          node.scrollTop = 2_000_000;
          return {
            clamped, maximum: node.scrollTop,
            tailGap: rows.getBoundingClientRect().bottom - node.getBoundingClientRect().bottom,
          };
        });
        await info.attach('native-scroll-limit', { body: JSON.stringify(bottom), contentType: 'application/json' });
        expect(bottom.maximum).toBe(bottom.clamped);
        expect(bottom.tailGap).toBeLessThanOrEqual(1);
        await expect(list).toHaveAttribute('data-content-above', '');
        await expect(list).not.toHaveAttribute('data-content-below');
        await expect(list.getByRole('radio').last()).toBeInViewport({ ratio: 0.98 });
        expect(await list.evaluate(node => getComputedStyle(node).getPropertyValue('--scroll-fade-bottom-edge').trim())).toBe('');

        await list.evaluate(node => { node.scrollTop -= 3; });
        await expect(list).toHaveAttribute('data-content-below', '');
      } finally {
        await page.close();
      }
    });
  }
}
