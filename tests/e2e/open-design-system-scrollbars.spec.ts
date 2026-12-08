import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Locator } from '@playwright/test';
import { createService } from '../../src/service/index.js';

test.use({
  viewport: { width: 320, height: 1000 },
  launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] },
});

function scrollbar(element: Locator, axis: 'x' | 'y') {
  return element.evaluate((node, direction) => {
    const style = getComputedStyle(node);
    const part = (name: string) => getComputedStyle(node, `::-webkit-scrollbar${name}`);
    const button = part('-button');
    const horizontal = direction === 'x';
    const { width, height } = node.getBoundingClientRect();
    return {
      standard: [style.scrollbarWidth, style.scrollbarColor],
      button: [button.display, button.width, button.height],
      size: horizontal ? part('').height : part('').width,
      track: part('-track').backgroundColor,
      thumb: part('-thumb').backgroundColor,
      gutter: horizontal ? Math.round(height) - node.clientHeight : Math.round(width) - node.clientWidth,
      overflow: horizontal ? node.scrollWidth - node.clientWidth : node.scrollHeight - node.clientHeight,
    };
  }, axis);
}

for (const theme of ['dark', 'light']) {
  test(`the Open Design System table and document scroll without arrows in ${theme}`, async ({ page }, info) => {
    const root = await mkdtemp(join(tmpdir(), 'open-design-scrollbars-'));
    const service = await createService({ stateDir: join(root, 'state'), registryDir: root, controlPort: 0, previewPort: 0 });
    try {
      const created = await service.operations.execute('design_create_design_system', { name: 'Helpra Reference', slug: 'system-helpra' },
        { kind: 'agent', trustedLocal: false });
      if (!created.ok) throw new Error(JSON.stringify(created.error));
      await writeFile(join(root, 'systems/system-helpra/README.md'), [
        '# Reference', '', '## Corner radii', '', '| Surface or component | Token | Radius |', '| --- | --- | --- |',
        '| Section window or modal | `radius-window` | 17px |',
        '| Message composer | `radius-composer` | 15px |',
        '| Card, popover or floating menu | `radius-card` | 13px |',
        '| Form field, primary action, navigation item or row in a selectable table | `radius-control` | 8px |',
        '| Selected tab | `radius-tab` | 7px |',
        '| Badge or counter | `radius-detail` | 6px |',
        '| Message bubble tail | `radius-tail` | 4px |',
        '| Avatar, toggle or status dot | `radius-pill` | 999px |', '',
      ].join('\n'));
      await page.goto(service.controlOrigin);
      await page.getByRole('tab', { name: /Дизайн-системы/ }).click();
      await page.locator('.ds-catalog-main').filter({ hasText: 'Helpra Reference' }).click();

      const feed = page.locator('.ds-feed');
      const table = feed.locator('.system-markdown-table').filter({
        has: page.getByRole('cell', { name: 'radius-pill', exact: true }),
      });
      await page.locator('html').evaluate((element, value) => { element.dataset.theme = value; }, theme);
      await expect(table).toBeVisible();
      await table.screenshot({ path: info.outputPath(`radius-table-${theme}.png`) });
      await feed.screenshot({ path: info.outputPath(`document-scrollbar-${theme}.png`) });

      const transparent = 'rgba(0, 0, 0, 0)';
      for (const [element, axis] of [[table, 'x'], [feed, 'y']] as const) {
        const appearance = await scrollbar(element, axis);
        expect(appearance.overflow, `${axis} overflow`).toBeGreaterThan(0);
        expect.soft(appearance, `${axis} scrollbar`).toMatchObject({
          standard: ['auto', 'auto'], button: ['none', '0px', '0px'], size: '6px', track: transparent,
          gutter: axis === 'x' ? 6 : 12,
        });
        expect.soft(appearance.thumb).not.toBe(transparent);
      }
      await page.setViewportSize({ width: 1280, height: 720 });
      await expect.poll(async () => (await scrollbar(table, 'x')).overflow).toBe(0);
    } finally {
      await service.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}
