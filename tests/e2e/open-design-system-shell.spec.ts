import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDemoProject } from '../../src/project/index.js';
import { createService } from '../../src/service/index.js';
import { test, expect, type Locator } from '@playwright/test';
import { expectHeaderShadowAboveContent } from './chrome-shadows.js';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

async function expectTransparentControl(control: Locator): Promise<void> {
  await expect(control).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(control).toHaveCSS('box-shadow', 'none');
}

async function createRichHelpraDs(targetDir: string, seedProjectDir: string): Promise<void> {
  await cp(path.join(repoRoot, 'design-system/helpra'), targetDir, { recursive: true });
  await cp(path.join(seedProjectDir, 'design-system/tokens'), path.join(targetDir, 'tokens'), {
    recursive: true,
  });
  await cp(path.join(seedProjectDir, 'design-system/rules'), path.join(targetDir, 'rules'), {
    recursive: true,
  });
  const systemJson = JSON.parse(
    await readFile(path.join(seedProjectDir, 'design-system/system.json'), 'utf8'),
  ) as Record<string, unknown>;
  systemJson.id = 'system-helpra';
  systemJson.name = 'Helpra DS';
  systemJson.extensions = {
    canonical: {
      manifest: 'design-system/manifest.json',
      tokens: 'design-system/tokens.json',
    },
  };
  await writeFile(path.join(targetDir, 'system.json'), `${JSON.stringify(systemJson, null, 2)}\n`);
}

test('Open Design System shell (artboard-hd-ds-shell-dark): 1-to-1 header/layout, DS switcher, 12 topics scroll-spy, 12px alpha fade, Dark/Light themes, and inline token persistence across reload', async ({
  browser,
}) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'helpra-open-ds-shell-'));
  const stateDir = path.join(dir, 'state');
  const seedProject = path.join(dir, 'seed-project');
  const helpraDsRoot = path.join(dir, 'system-helpra');
  const accountingDsRoot = path.join(dir, 'system-accounting');

  await createDemoProject(seedProject);
  await createRichHelpraDs(helpraDsRoot, seedProject);

  // Fix tokens.json dark bg/panel to canonical #1d1d1d / #2a2a2a matching artboard-hd-ds-shell-dark
  const tokensJsonPath = path.join(helpraDsRoot, 'tokens.json');
  const tokensJson = JSON.parse(await readFile(tokensJsonPath, 'utf8')) as {
    color: { tokens: Array<{ name: string; value: { light: string; dark: string } }> };
  };
  for (const tok of tokensJson.color.tokens) {
    if (tok.name === 'bg') tok.value.dark = '#1D1D1D';
    if (tok.name === 'panel') tok.value.dark = '#2A2A2A';
    if (tok.name === 'card-bg') tok.value.dark = '#3A3A3A';
    if (tok.name === 'card-in') tok.value.dark = '#454545';
    if (tok.name === 'panel-strong') tok.value.dark = '#363636';
    if (tok.name === 'line') tok.value.dark = '#434343';
    if (tok.name === 'works-primary-bg') tok.value.light = '#DB9F82';
    if (tok.name === 'works-primary-ink') tok.value.light = '#37180D';
  }
  await writeFile(tokensJsonPath, `${JSON.stringify(tokensJson, null, 2)}\n`);

  // Second registered DS with distinct token values and an additional palette
  await cp(path.join(seedProject, 'design-system'), accountingDsRoot, { recursive: true });
  const accSysPath = path.join(accountingDsRoot, 'system.json');
  const accSys = JSON.parse(await readFile(accSysPath, 'utf8')) as Record<string, unknown>;
  accSys.id = 'system-accounting';
  accSys.name = 'Mobile Design System';
  await writeFile(accSysPath, `${JSON.stringify(accSys, null, 2)}\n`);
  const accFoundPath = path.join(accountingDsRoot, 'tokens/foundation.tokens.json');
  const accFound = JSON.parse(await readFile(accFoundPath, 'utf8')) as {
    foundation: { color: Record<string, unknown>; spacing?: Record<string, unknown> };
  };
  accFound.foundation.spacing = {
    'space-4': { $type: 'dimension', $value: { value: 24, unit: 'px' } },
  };
  accFound.foundation.color.dtcgOnly = {
    buttonSecondaryBg: { $type: 'color', $value: { colorSpace: 'srgb', components: [1, 1, 0] } },
  };
  await writeFile(accFoundPath, `${JSON.stringify(accFound, null, 2)}\n`);
  const contrastTokensPath = path.join(accountingDsRoot, 'tokens.css');
  await writeFile(contrastTokensPath, [
    ':root[data-theme="dark"] {',
    '  --bg: #1D1D1D;',
    '  --panel: #2A2A2A;',
    '  --cardBg: #3A3A3A;',
    '  --card-in: #454545;',
    '  --panel-strong: #363636;',
    '}',
    ':root, [data-theme="light"] {',
    '  --bg: #4C3F3A;',
    '  --cardBg: #62473E;',
    '}',
    '[data-theme="contrast"] {',
    '  --panel: #59443C;',
    '  --window: var(--panel);',
    '  --card-in: #754F41;',
    '  --accent: #DBA48E;',
    '}',
    '',
  ].join('\n'));

  const service = await createService({
    stateDir,
    controlPort: 0,
    previewPort: 0,
    loopbackAutoAuth: true,
  });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  try {
    await service.workspace.registerDesignSystem({ rootPath: helpraDsRoot, name: 'Helpra DS' });
    await service.workspace.registerDesignSystem({ rootPath: accountingDsRoot, name: 'Mobile Design System' });
    await service.workspace.openProject({ rootPath: seedProject });

    // 1. Open Home, switch to Дизайн-системы tab, open Helpra DS
    await page.goto(service.controlOrigin);
    await expect(page.getByRole('heading', { name: 'Ваши проекты' })).toBeVisible();
    await page.getByRole('tab', { name: /Дизайн-системы/ }).click();
    await page.locator('.ds-catalog-main').filter({ hasText: 'Helpra DS' }).click();

    const shell = page.locator('.ds-shell');
    await expect(shell).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    // 2. Verify Header 1-to-1: ONLY logo button + switcher trigger, zero buttons on the right
    const header = page.locator('.ds-shell-header');
    await expect(header.locator('button')).toHaveCount(2);
    const headerBox = await header.boundingBox();
    expect(headerBox?.height).toBe(48);
    await expect(page.locator('#system-trigger')).toHaveText('Helpra DS');
    await expectTransparentControl(header.locator('.ds-shell-brand'));
    await expectTransparentControl(header.locator('#system-trigger'));
    const feedLayer = await page.addStyleTag({ content: '.ds-feed { position: relative; z-index: 60; background: var(--bg); }' });
    await expectHeaderShadowAboveContent(page, '.ds-shell-header', 650);

    // 3. Verify Screen Layout: centered feed in full 1440px viewport + left nav on canvas bg (~40px gap, ~60px down)
    const [pagesBox, navBox] = await Promise.all([
      page.locator('.ds-pages').boundingBox(),
      page.locator('#ds-nav').boundingBox(),
    ]);
    if (!pagesBox || !navBox) throw new Error('Expected .ds-pages and #ds-nav bounds');
    expect(pagesBox.width).toBe(760);
    expect(Math.abs(pagesBox.x - (1440 - (pagesBox.x + pagesBox.width)))).toBeLessThanOrEqual(2);
    expect(Math.round(pagesBox.x - (navBox.x + navBox.width))).toBe(40);
    expect(Math.round(navBox.y - 48)).toBe(60);

    // Nav sits directly on canvas background with no panel or border
    const navBg = await page.locator('#ds-nav').evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(navBg).toBe('rgba(0, 0, 0, 0)');
    const shellBg = await shell.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(shellBg).toBe('rgb(29, 29, 29)');
    const cardBg = await page.locator('#sec-colors').evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(cardBg).toBe('rgb(42, 42, 42)');

    // Color table has NO copy buttons on the right; clickable pills have --shadow-lift
    await expect(page.locator('#sec-colors .helpra-icon-button')).toHaveCount(0);
    expect(await page.locator('#sec-colors .ds-col-head').first().locator('span').allTextContents())
      .toEqual(['Название', 'Светлая', 'Тёмная']);
    const chipShadow = await page
      .locator('.ds-color-chip')
      .first()
      .evaluate((el) => getComputedStyle(el).boxShadow);
    expect(chipShadow).not.toBe('none');
    const valueShadow = await page
      .locator('.ds-value-field')
      .first()
      .evaluate((el) => getComputedStyle(el).boxShadow);
    expect(valueShadow).not.toBe('none');

    // Capture Dark + Light screenshots if requested via HELPRA_OPEN_DS_CAPTURE_DIR
    const captureDir = process.env.HELPRA_OPEN_DS_CAPTURE_DIR;
    if (captureDir) {
      await mkdir(captureDir, { recursive: true });
      await page.screenshot({
        path: path.join(captureDir, 'open-ds-impl-dark.png'),
        animations: 'disabled',
      });
    }

    // Verify Light theme («Гибрид») surface tokens cleanly
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'light';
    });
    await expect.poll(async () => shell.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(
      'rgb(232, 227, 218)',
    );
    await expect
      .poll(async () => page.locator('#sec-colors').evaluate((el) => getComputedStyle(el).backgroundColor))
      .toBe('rgb(237, 234, 229)');
    await expectHeaderShadowAboveContent(page, '.ds-shell-header', 650);
    await feedLayer.evaluate(style => { style.parentNode?.removeChild(style); });
    if (captureDir) {
      await page.screenshot({
        path: path.join(captureDir, 'open-ds-impl-light.png'),
        animations: 'disabled',
      });
    }
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await expect.poll(async () => shell.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(
      'rgb(29, 29, 29)',
    );

    // 4. Verify 12 topics, click scroll-spy, and 12px alpha fade on scroll
    const expectedTopics = [
      'Обзор',
      'Цвета',
      'Типографика',
      'Отступы',
      'Скругления',
      'Тени',
      'Размер шрифта',
      'Начертание',
      'Межстрочный интервал',
      'Анимации',
      'Компоненты',
      'Ассеты',
    ];
    const topicItems = page.locator('#ds-nav .ds-nav__item');
    await expect(topicItems).toHaveCount(12);
    expect(await topicItems.allTextContents()).toEqual(expectedTopics);

    const feed = page.locator('.ds-feed');
    await expect(feed).not.toHaveAttribute('data-scrolled');
    expect(await feed.evaluate((el) => getComputedStyle(el).maskImage)).toBe('none');
    await expect(topicItems.nth(0)).toHaveAttribute('aria-current', 'location');
    await expectTransparentControl(topicItems.nth(1));
    await expectTransparentControl(topicItems.nth(0));
    const pill = page.locator('#ds-nav .ds-nav__pill');
    await expect(pill).toBeVisible();
    await expect(pill).not.toHaveCSS('box-shadow', 'none');
    await expect(pill).toHaveCSS('background-color', 'rgb(72, 55, 47)');

    await topicItems.filter({ hasText: 'Компоненты' }).click();
    await expect.poll(() => page.locator('#sec-components').evaluate((el) => Math.round(el.getBoundingClientRect().top))).toBe(72);
    await expect(topicItems.filter({ hasText: 'Компоненты' })).toHaveAttribute('aria-current', 'location');
    for (const [theme, ring] of [['light', 'rgb(157, 69, 47)'], ['dark', 'rgb(217, 130, 97)']]) {
      const select = page.locator(`.ds-preview-stage[data-theme="${theme}"]`).getByRole('combobox', { name: 'Роль сотрудника' });
      await expect(select).toHaveCSS('font-weight', '450');
      await select.focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Shift+Tab');
      await expect(select).toBeFocused();
      await expect(select).toHaveCSS('outline-offset', '2px');
      await expect(select).toHaveCSS('outline-color', 'rgba(0, 0, 0, 0)');
      const shadow = () => select.evaluate(el => getComputedStyle(el).boxShadow);
      await expect.poll(shadow).toContain(`${ring} 0px 0px 0px 2px`);
      expect(await shadow()).not.toContain('inset');
    }
    const componentRows = page.locator('#sec-components .ds-comp-row');
    expect(await componentRows.count()).toBeGreaterThanOrEqual(6);
    for (const row of await componentRows.all()) {
      const stages = row.locator('.ds-preview-stack > .ds-preview-stage');
      await expect(stages).toHaveCount(2);
      await expect(stages.nth(0)).toHaveAttribute('data-theme', 'light');
      await expect(stages.nth(1)).toHaveAttribute('data-theme', 'dark');
      expect(await stages.nth(0).textContent()).toBe(await stages.nth(1).textContent());
      await expect(row.getByText(/^(Светлая|Тёмная)$/)).toHaveCount(0);
    }
    const buttonStages = componentRows.first().locator('.ds-preview-stage');
    await expect(buttonStages.nth(0)).toHaveCSS('background-color', 'rgb(237, 234, 229)');
    await expect(buttonStages.nth(1)).toHaveCSS('background-color', 'rgb(29, 29, 29)');
    const captureDirMulti = process.env.HELPRA_OPEN_DS_MULTI_CAPTURE_DIR;
    if (captureDirMulti) {
      await mkdir(captureDirMulti, { recursive: true });
      await page.screenshot({ path: path.join(captureDirMulti, 'open-ds-multi-components.png'), animations: 'disabled' });
    }

    // Click 'Отступы' -> scrolls feed, sets data-scrolled, applies 12px alpha mask, updates scroll-spy
    await topicItems.filter({ hasText: 'Отступы' }).click();
    await expect(feed).toHaveAttribute('data-scrolled', '');
    await expect(topicItems.filter({ hasText: 'Отступы' })).toHaveAttribute('aria-current', 'location');
    const activeMask = await feed.evaluate((el) => getComputedStyle(el).maskImage);
    expect(activeMask).toContain('12px');

    // Click 'Ассеты' (bottom topic) -> updates scroll-spy to last topic
    await topicItems.filter({ hasText: 'Ассеты' }).click();
    await expect(topicItems.filter({ hasText: 'Ассеты' })).toHaveAttribute('aria-current', 'location');

    // Scroll back to top (scrollTop === 0) -> removes data-scrolled & alpha mask
    await feed.evaluate((el) => el.scrollTo({ top: 0, behavior: 'instant' }));
    await expect(feed).not.toHaveAttribute('data-scrolled');
    expect(await feed.evaluate((el) => getComputedStyle(el).maskImage)).toBe('none');
    await expect(topicItems.nth(0)).toHaveAttribute('aria-current', 'location');

    // 5. Switch DS via header dropdown (clean text rows, no icons, copper highlight + shadow-lift on active)
    await page.locator('#system-trigger').click();
    const menuItems = page.locator('#systems [role="menuitemradio"]');
    await expect(menuItems).toHaveCount(2);
    await expect(menuItems.nth(0).locator('svg')).toHaveCount(0);
    await expect(menuItems.nth(0)).toHaveAttribute('aria-checked', 'true');
    await expectTransparentControl(menuItems.nth(1));
    await expect(menuItems.nth(0)).toHaveCSS('background-color', 'rgb(72, 55, 47)');
    const selectedMenuShadow = await menuItems.nth(0).evaluate((el) => getComputedStyle(el).boxShadow);
    expect(selectedMenuShadow).not.toBe('none');

    await menuItems.filter({ hasText: 'Mobile Design System' }).click();
    await expect(page.locator('#system-trigger')).toHaveText('Mobile Design System');
    await expect(page.getByLabel('space-4 (px)', { exact: true })).toHaveValue('24');
    await expect(page.locator('.ds-doc-card__filename').filter({ hasText: /^rules\/layout\.md$/ })).toBeAttached();

    await topicItems.filter({ hasText: 'Цвета' }).click();
    await expect.poll(() => page.locator('#sec-colors').evaluate((el) => Math.round(el.getBoundingClientRect().top))).toBe(72);
    await expect(topicItems.filter({ hasText: 'Цвета' })).toHaveAttribute('aria-current', 'location');
    const groupedHeader = page.locator('#sec-colors .ds-col-head.ds-grid-colors-grouped').first();
    expect(await groupedHeader.locator('span').allTextContents()).toEqual(['Палитра', 'Тема', 'Цвета']);
    const bgRow = page.locator('#sec-colors .ds-row').first();
    expect(await bgRow.locator('.ds-color-theme').allTextContents()).toEqual(['Светлая', 'Тёмная', 'dtcgOnly', 'Контрастная']);
    await expect(bgRow.locator('.ds-color-chip')).toHaveCount(4);
    await expect(bgRow.locator('.ds-color-chip').last()).not.toHaveCSS('box-shadow', 'none');
    await expect(page.locator('#sec-colors .helpra-icon-button')).toHaveCount(0);
    const buttons = page.locator('#sec-components .ds-comp-row').first().locator('.ds-preview-stage');
    await expect(buttons).toHaveCount(4);
    const dtcgStage = buttons.and(page.locator('[data-theme="dtcgOnly"]'));
    await expect(dtcgStage.getByRole('button', { name: 'Отмена' })).toHaveCSS('background-color', 'rgb(255, 255, 0)');
    const contrastStage = page.locator('#sec-components .ds-preview-stage[data-theme="contrast"]').first();
    await expect(contrastStage).toHaveCSS('background-color', 'rgb(76, 63, 58)');
    if (captureDirMulti) {
      await page.screenshot({ path: path.join(captureDirMulti, 'open-ds-multi-colors.png'), animations: 'disabled' });
    }
    const contrastBg = page.getByLabel('HEX bg · Контрастная', { exact: true });
    await expect(contrastBg).toHaveValue('#4C3F3A');
    await contrastBg.fill('#654536');
    await expect(contrastStage).toHaveCSS('background-color', 'rgb(101, 69, 54)');
    await expect(dtcgStage).toHaveCSS('background-color', 'rgb(76, 63, 58)');
    await expect(shell).toHaveAttribute('data-save-state', 'idle');
    expect(await readFile(contrastTokensPath, 'utf8')).toContain('--bg: #654536;');

    const contrastCard = page.locator('#sec-components [data-theme="contrast"] .helpra-card').first();
    const dtcgCard = page.locator('#sec-components [data-theme="dtcgOnly"] .helpra-card').first();
    const darkCard = page.locator('#sec-components [data-theme="dark"] .helpra-card').first();
    await expect(contrastCard).toHaveCSS('background-color', 'rgb(98, 71, 62)');
    await page.getByLabel('HEX card-bg · Контрастная', { exact: true }).fill('#725347');
    await expect(contrastCard).toHaveCSS('background-color', 'rgb(114, 83, 71)');
    await expect(dtcgCard).toHaveCSS('background-color', 'rgb(98, 71, 62)');
    await expect(darkCard).toHaveCSS('background-color', 'rgb(58, 58, 58)');
    await expect(shell).toHaveAttribute('data-save-state', 'idle');
    const persistedCss = await readFile(contrastTokensPath, 'utf8');
    expect(persistedCss).toContain('--cardBg: #725347;');
    expect(persistedCss).not.toContain('--card-bg:');
    const componentPage = await context.newPage();
    try {
      await componentPage.setContent(`<style>${persistedCss}\n.card { background: var(--cardBg); }</style><div class="card">Card</div>`);
      for (const [theme, background] of [
        ['light', 'rgb(98, 71, 62)'],
        ['dark', 'rgb(58, 58, 58)'],
        ['dtcgOnly', 'rgb(98, 71, 62)'],
        ['contrast', 'rgb(114, 83, 71)'],
      ] as const) {
        await componentPage.locator('html').evaluate((el, id) => { el.dataset.theme = id; }, theme);
        await expect(componentPage.locator('.card')).toHaveCSS('background-color', background);
      }
    } finally {
      await componentPage.close();
    }
    await page.reload();
    await expect(contrastBg).toHaveValue('#654536');
    await expect(contrastStage).toHaveCSS('background-color', 'rgb(101, 69, 54)');
    await expect(contrastCard).toHaveCSS('background-color', 'rgb(114, 83, 71)');
    await page.evaluate(() => {
      localStorage.setItem('helpra.ui.language', 'en');
      window.dispatchEvent(new Event('storage'));
    });
    await expect(groupedHeader.locator('span')).toHaveText(['Palette', 'Theme', 'Colors']);
    await expect(page.getByLabel('HEX bg · Contrast', { exact: true })).toHaveValue('#654536');
    await page.evaluate(() => {
      localStorage.setItem('helpra.ui.language', 'ru');
      window.dispatchEvent(new Event('storage'));
    });

    // Switch back to Helpra DS
    await page.locator('#system-trigger').click();
    await page.locator('#systems [role="menuitemradio"]').filter({ hasText: 'Helpra DS' }).click();
    await expect(page.locator('#system-trigger')).toHaveText('Helpra DS');
    await expect(page.getByLabel('space-4 (px)', { exact: true })).toHaveValue('16');

    // 6. Inline edit simple tokens + live preview + persistence across reload
    const space4Input = page.getByLabel('space-4 (px)', { exact: true });
    await space4Input.fill('28');
    await expect
      .poll(async () => shell.evaluate((el) => getComputedStyle(el).getPropertyValue('--space-4').trim()))
      .toBe('28px');

    const accentDarkHex = page.getByLabel('HEX accent · Тёмная', { exact: true });
    await accentDarkHex.fill('#E07A5F');
    await expect
      .poll(async () => shell.evaluate((el) => getComputedStyle(el).getPropertyValue('--accent').trim()))
      .toBe('#E07A5F');

    await expect(shell).toHaveAttribute('data-save-state', 'idle');

    // Reload browser -> stays on Helpra DS and retains persisted edits from disk
    await page.reload();
    await expect(page.locator('#system-trigger')).toHaveText('Helpra DS');
    await expect(page.getByLabel('space-4 (px)', { exact: true })).toHaveValue('28');
    await expect(page.getByLabel('HEX accent · Тёмная', { exact: true })).toHaveValue('#E07A5F');

    const persistedTokensJson = await readFile(tokensJsonPath, 'utf8');
    expect(persistedTokensJson).toContain('"28px"');
    expect(persistedTokensJson).toContain('"#E07A5F"');

    // 7. Click Helpra logo -> returns to Home screen H01/H02
    await page.getByRole('button', { name: 'На главный экран' }).click();
    await expect(page.getByRole('heading', { name: 'Ваши проекты' })).toBeVisible();

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  } finally {
    await context.close();
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
});
