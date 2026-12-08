import type { Locator } from '@playwright/test';
import { setCanvasPreferences } from '../ui/canvas-multiselect-browser.js';
import { test, expect } from './fixture.js';

test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

test('Canvas keeps the controls 16 pixels from each open panel and uses the canvas color in both themes', async ({ page, design }) => {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`);
  const workspace = page.locator('.workspace');
  const header = page.locator('.app-header');
  await expect(workspace).toBeVisible();
  for (const theme of ['dark', 'light']) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    await expect(header).toHaveCSS('background-color', await page.locator('.workspace-area').evaluate(node => getComputedStyle(node).backgroundColor));
    await expect(header).toHaveCSS('box-shadow', 'none');
  }
  const controls = page.locator('.zoom-control');
  for (const [trigger, panelSelector] of [
    [page.locator('.header-approvals-btn'), '.approvals-panel'],
    [page.locator('.comment-list-toggle'), '.discussions-panel'],
    [controls.locator('.zoom-properties-toggle'), '.inspector-panel:not(.discussions-panel)'],
  ] as const) {
    await trigger.click();
    const panel = page.locator(panelSelector);
    await expect(panel).toBeVisible();
    await expect.poll(async () => {
      const [toolbarBox, panelBox] = await Promise.all([controls.boundingBox(), panel.boundingBox()]);
      return toolbarBox && panelBox && Math.round(panelBox.x - toolbarBox.x - toolbarBox.width);
    }).toBe(16);
    await trigger.click();
    await expect(panel).toHaveCount(0);
  }
});

test('opening and switching the Home language does not make a short page scroll', async ({ page, design }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto(design.controlOrigin);
  await expect(page.getByRole('heading', { name: 'Ваши проекты' })).toBeVisible();
  const readOverflow = () => page.evaluate(() => {
    const root = document.documentElement;
    return { width: root.clientWidth, overflow: root.scrollHeight - root.clientHeight };
  });
  const before = await readOverflow();
  expect(before.overflow).toBe(0);
  await page.getByRole('button', { name: 'Язык интерфейса · RU' }).click();
  await expect(page.getByRole('button', { name: 'English', exact: true })).toBeVisible();
  expect(await readOverflow()).toEqual(before);
  const samples = page.evaluate(() => new Promise<number[]>(resolve => {
    const values: number[] = [];
    const until = performance.now() + 600;
    function frame() {
      const root = document.documentElement;
      values.push(root.scrollHeight - root.clientHeight);
      if (performance.now() < until) requestAnimationFrame(frame);
      else resolve(values);
    }
    requestAnimationFrame(frame);
  }));
  await page.getByRole('button', { name: 'English', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your projects' })).toBeVisible();
  expect(Math.max(...await samples)).toBe(0);
  expect(await readOverflow()).toEqual(before);
});

async function zoomTransitionFrames(trigger: Locator) {
  return trigger.evaluate(element => {
    const panel = document.getElementById(element.getAttribute('aria-controls') ?? '');
    const preset = [...(panel?.querySelectorAll('.zoom-presets button') ?? [])].find(button => button.textContent === '100%');
    if (!(element instanceof HTMLButtonElement) || !panel || !preset) throw new Error('Missing zoom popover or 100% preset');

    const measure = () => {
      const menu = panel.getBoundingClientRect();
      const button = preset.getBoundingClientRect();
      const style = getComputedStyle(panel);
      return {
        display: style.display,
        direction: style.flexDirection,
        opacity: Number(style.opacity),
        clientWidth: panel.clientWidth,
        scrollWidth: panel.scrollWidth,
        horizontalScrollbar: panel.offsetHeight - panel.clientHeight,
        verticalScrollbar: panel.offsetWidth - panel.clientWidth,
        presetFits: button.width > 0 && button.left >= menu.left && button.right <= menu.right &&
          button.top >= menu.top && button.bottom <= menu.bottom && menu.right <= innerWidth &&
          preset.scrollWidth <= preset.clientWidth,
      };
    };

    element.click();
    const frames = [measure()];
    const animations = panel.getAnimations();
    return new Promise<typeof frames>(resolve => {
      function frame() {
        frames.push(measure());
        if (animations.some(animation => animation.pending || animation.playState === 'running')) requestAnimationFrame(frame);
        else resolve(frames);
      }
      requestAnimationFrame(frame);
    });
  });
}

test.describe('zoom popover', () => {
  test.use({ viewport: { width: 1440, height: 960 } });

  for (const theme of ['dark', 'light'] as const) {
    for (const language of ['ru', 'en'] as const) {
      test(`keeps the preset row inside the panel on every animation frame in ${theme}/${language}`, async ({ design, page }, info) => {
        await setCanvasPreferences(page, theme, language);
        await page.emulateMedia({ colorScheme: theme, reducedMotion: 'no-preference' });
        await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        await expect(page.locator('html')).toHaveAttribute('lang', language);
        const trigger = page.getByRole('button', { name: language === 'ru' ? 'Масштаб' : 'Zoom', exact: true });
        const menu = page.locator('.zoom-menu');
        await expect(trigger).toBeVisible();
        await expect(menu).toBeHidden();

        const opening = await zoomTransitionFrames(trigger);
        await expect(menu.getByRole('button', { name: '100%', exact: true })).toBeVisible();
        await page.screenshot({ path: info.outputPath('zoom-open.png') });
        const closing = await zoomTransitionFrames(trigger);
        await expect(menu).toBeHidden();
        await info.attach('zoom-frames.json', { body: JSON.stringify({ opening, closing }), contentType: 'application/json' });

        for (const frames of [opening, closing]) {
          expect(frames.some(({ opacity }) => opacity > 0 && opacity < 1)).toBe(true);
        }
        const displayed = [...opening, ...closing].filter(({ display }) => display !== 'none');
        expect(displayed.filter(frame => frame.scrollWidth > frame.clientWidth ||
          frame.horizontalScrollbar || frame.verticalScrollbar || !frame.presetFits)).toEqual([]);
        expect(new Set(displayed.map(frame => frame.clientWidth)).size).toBe(1);

        await page.emulateMedia({ reducedMotion: 'reduce' });
        expect((await zoomTransitionFrames(trigger)).map(({ opacity }) => opacity)).toEqual([1, 1]);
        expect((await zoomTransitionFrames(trigger)).every(({ display }) => display === 'none')).toBe(true);
      });
    }
  }
});
