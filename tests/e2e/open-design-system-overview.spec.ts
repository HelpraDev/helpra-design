import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { createService } from '../../src/service/index.js';

test('opens Markdown documents in separate cards and follows the active overview document', async ({ page }) => {
  const root = await mkdtemp(path.join(tmpdir(), 'open-design-overview-'));
  const service = await createService({ stateDir: path.join(root, 'state'), registryDir: root });
  try {
    const created = await service.operations.execute('design_create_design_system', { name: 'Helpra Overview', slug: 'system-helpra' },
      { kind: 'agent', trustedLocal: false });
    if (!created.ok) throw new Error(JSON.stringify(created.error));
    const system = path.join(root, 'systems', 'system-helpra');
    await writeFile(path.join(system, 'README.md'), '# Настоящий README\n\nПолный вводный текст.\n\n## Последняя секция README\n\nПоследний абзац README.');
    await writeFile(path.join(system, 'calm-style.md'), [
      '# Спокойный стиль', '', 'Первый абзац с `--ink`.', '', 'Второй абзац.', '', '---', '',
      '| Токен | Значение | Тёмная |', '| --- | --- | --- |', '| `--ink` | Цвет текста | `#1d1d1d` |', '| `--panel` | Фон панели | `#2a2a2a` |', '',
      '- [x] Готово', '- Обычный пункт', '',
      '<script>window.overviewXss = true</script>', '<img src=x onerror="window.overviewXss=true">', '',
      '[опасная ссылка](javascript:alert%281%29)',
    ].join('\n'));
    await writeFile(path.join(system, 'patterns.md'), '# Паттерны интерфейса\n\nПереиспользуйте общие компоненты.');
    const longFilename = `guide-${'design-system-'.repeat(11)}.md`;
    await writeFile(path.join(system, longFilename), '# Длинное имя файла\n\nПравила оформления.');
    await writeFile(path.join(system, 'rules', 'owner-canon.md'), '# Канон владельца\n\nОбщие правила тонов.');
    await page.goto(service.controlOrigin);
    await page.getByRole('tab', { name: /Дизайн-системы/ }).click();
    await page.locator('.ds-catalog-main').filter({ hasText: 'Helpra Overview' }).click();
    const overview = page.locator('#sec-overview');
    const rail = page.locator('.ds-nav--overview');
    const feed = page.locator('.ds-feed');
    const dark = page.locator('html');
    const captureDir = process.env.HELPRA_OPEN_DS_CAPTURE_DIR;
    await expect(dark).toHaveAttribute('data-theme', 'dark');
    await expect(overview.getByText('Последний абзац README.')).toBeVisible();
    const card = page.locator('.ds-doc-card').filter({ has: page.getByRole('heading', { name: 'Спокойный стиль' }) });
    await expect(card.locator('header code')).toHaveText('calm-style.md');
    const table = card.getByRole('table');
    const tableRegion = card.locator('.system-markdown-table');
    await expect(table).toBeVisible();
    for (const theme of ['dark', 'light', 'dark']) {
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      await expect(tableRegion).toHaveCSS('border-top-width', '0px');
      await expect(tableRegion).toHaveCSS('border-radius', '12px');
      await expect(table).toHaveCSS('border-collapse', 'collapse');
      await expect(table.locator('thead')).toHaveCSS('border-bottom-width', '1px');
      await expect(table.getByRole('columnheader', { name: 'Тёмная' })).toHaveCSS('white-space', 'nowrap');
      await expect(table.getByText('#1d1d1d')).toHaveCSS('white-space', 'nowrap');
      await expect(table.locator('tbody tr').last()).toHaveCSS('border-top-width', '1px');
      if (captureDir) {
        await mkdir(captureDir, { recursive: true });
        await tableRegion.screenshot({ path: path.join(captureDir, `open-ds-table-${theme}.png`) });
      }
    }
    await expect(card.getByRole('listitem')).toHaveCount(2);
    await expect(card.locator('script, img, hr, details, svg:not(.helpra-checkbox svg), [aria-expanded], a[href^="javascript:"]')).toHaveCount(0);
    const taskCheckbox = card.getByRole('checkbox');
    await expect(taskCheckbox).toBeDisabled();
    await expect(taskCheckbox).toBeChecked();
    expect(await page.evaluate(() => Object.hasOwn(window, 'overviewXss'))).toBe(false);
    await expect(card).toHaveCSS('padding-top', '20px');
    await expect(card.locator('.ds-doc-card__body')).toHaveCSS('margin-top', '10px');
    await expect(card.locator('.system-markdown')).toHaveCSS('row-gap', '8px');
    await feed.evaluate(element => { element.scrollTop = 0; });
    await expect(rail).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(rail).toHaveCSS('opacity', '1');
    const overviewLink = rail.getByRole('button', { name: 'Обзор', exact: true });
    await expect(overviewLink).toHaveAttribute('aria-current', 'location');
    const patternsLink = rail.getByRole('button', { name: 'Паттерны интерфейса' });
    await patternsLink.click();
    await expect(patternsLink).toHaveAttribute('aria-current', 'location');
    const rightPill = rail.locator('.sliding-pill');
    await expect(rightPill).toHaveCount(1);
    await expect(patternsLink).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    const aligned = (link: HTMLElement) => {
      const pill = link.parentElement?.querySelector('.sliding-pill');
      return Math.abs((pill?.getBoundingClientRect().top ?? 0) - link.getBoundingClientRect().top);
    };
    await expect.poll(() => patternsLink.evaluate(aligned)).toBeLessThan(1);
    await expect(rail).not.toHaveAttribute('inert');
    await expect(page.locator('.ds-doc-card').filter({ hasText: 'Канон владельца' }).locator('header code')).toHaveText('rules/owner-canon.md');
    const colors = page.locator('#sec-colors');
    await feed.evaluate((element, top) => { element.scrollTop += top; },
      await colors.evaluate(element => element.getBoundingClientRect().top - 72));
    await expect(rail).toHaveAttribute('inert');
    const leftRail = page.locator('#ds-nav');
    await expect(leftRail.locator('.sliding-pill')).toHaveCount(1);
    const colorsLink = leftRail.getByRole('button', { name: 'Цвета', exact: true });
    await expect(colorsLink).toHaveAttribute('aria-current', 'location');
    await expect.poll(() => colorsLink.evaluate(aligned)).toBeLessThan(1);
    await expect(rail).toHaveCSS('opacity', '0');
    await expect(rail).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 6, 0)');
    expect(await rail.evaluate(element => getComputedStyle(element).transitionProperty)).toContain('opacity');
    await feed.evaluate(element => { element.scrollTop = 0; });
    await expect(rail).not.toHaveAttribute('inert');
    await expect(rail).toHaveCSS('opacity', '1');
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    await expect(overviewLink).toHaveCSS('color', 'rgb(157, 69, 47)');
    await expect(page.locator('#ds-nav [aria-current]')).toHaveCSS('color', 'rgb(157, 69, 47)');
    if (captureDir) {
      await mkdir(captureDir, { recursive: true });
      await page.screenshot({ path: path.join(captureDir, 'open-ds-overview-light.png') });
      await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
      await page.screenshot({ path: path.join(captureDir, 'open-ds-overview-dark.png') });
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(rail).toHaveCSS('transition-duration', '0s');
    await expect(rightPill).toHaveCSS('transition-duration', '0s');
    const longCard = page.locator('.ds-doc-card').filter({ has: page.getByRole('heading', { name: 'Длинное имя файла' }) });
    const filename = longCard.locator('header code');
    for (const theme of ['dark', 'light']) {
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      for (const width of [700, 768, 1024, 1280, 1440]) {
        await page.setViewportSize({ width, height: 1000 });
        const bounds = await longCard.evaluate(card => {
          const header = card.querySelector('header');
          const name = header?.querySelector('code');
          if (!header || !name) throw new Error('Missing document header or filename');
          return {
            left: name.getBoundingClientRect().left - header.getBoundingClientRect().left,
            right: header.getBoundingClientRect().right - name.getBoundingClientRect().right,
            truncated: name.scrollWidth > name.clientWidth,
          };
        });
        expect(bounds.left).toBeGreaterThanOrEqual(0);
        expect(bounds.right).toBeCloseTo(0);
        expect(bounds.truncated).toBe(width > 780);
        if (width > 780) await expect(filename).toHaveCSS('text-overflow', 'ellipsis');
        else await expect(filename).toHaveCSS('overflow-wrap', 'anywhere');
        await expect(filename).toHaveAttribute('data-tooltip', longFilename);
      }
    }
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});
