import type { Locator } from '@playwright/test';
import { test, expect } from './fixture.js';
import { pngPixel } from './artifact-checks.js';
import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';

function luminance(color: string): number {
  const channels = color.match(/[\d.]+/g)?.map(Number) ?? [];
  expect(channels).toHaveLength(3);
  const [red = 0, green = 0, blue = 0] = channels.map(value => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function hairline(header: Locator) {
  return header.evaluate(element => {
    const style = getComputedStyle(element, '::after');
    return { opacity: style.opacity, height: style.height, color: style.backgroundColor };
  });
}

const backdropOffsets = [0, 1, 2, 3, 8, 14, 40];

async function expectSolidBackdrop(header: Locator, content: Locator, background: string): Promise<void> {
  const edge = await header.evaluate(element => Math.round(element.getBoundingClientRect().bottom));
  const x = await content.evaluate(element => Math.ceil(element.getBoundingClientRect().left) + 4);
  expect(await content.evaluate((element, point) =>
    point.offsets.every(offset => document.elementFromPoint(point.x, point.edge + offset) === element),
  { x, edge, offsets: backdropOffsets })).toBe(true);
  const pixels = await header.page().screenshot({ scale: 'css', clip: { x, y: edge, width: 1, height: 41 } });
  const expected = background.match(/\d+/g)?.map(Number) ?? [];
  expect(expected).toHaveLength(3);
  const samples = backdropOffsets.map(offset => ({ offset, rgb: pngPixel(pixels, 0, offset).slice(0, 3) }));
  for (const { offset, rgb } of samples) {
    const delta = Math.max(...expected.map((channel, index) => Math.abs(channel - (rgb[index] ?? 0))));
    expect(delta, `Row +${offset}px RGB = ${rgb.join(', ')}`).toBeLessThanOrEqual(1);
  }
  await test.info().attach('header-backdrop-pixels', { body: JSON.stringify(samples), contentType: 'application/json' });
}

for (const theme of ['dark', 'light'] as const) {
  const pageSurface = theme === 'dark' ? 'rgb(29, 29, 29)' : 'rgb(232, 227, 218)';
  const separator = theme === 'dark' ? 'color(srgb 0.905882 0.894118 0.870588 / 0.14)' :
    'color(srgb 0.690196 0.670588 0.643137 / 0.48)';
  const mcpSurface = theme === 'dark' ? 'rgb(69, 69, 69)' : 'rgb(255, 255, 255)';
  const toolbarSurface = theme === 'dark' ? 'rgb(42, 42, 42)' : 'rgb(252, 251, 249)';

  test(`home header tracks its own scroll in ${theme}`, async ({ design, page }) => {
    await page.addInitScript(value => localStorage.setItem('helpra-design-ui-theme', value), theme);
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 900, height: 220 });
    await page.goto(design.controlOrigin);
    const header = page.locator('.home-topbar');
    const main = page.locator('.home-main');
    await expect(header).toHaveCSS('background-color', pageSurface);
    await expect(header).toHaveCSS('box-shadow', 'none');
    await expect(header.getByTestId('home-mcp-settings-btn')).toHaveCSS('background-color', mcpSurface);
    for (const control of await header.locator('.home-lang-switch, .language-trigger, .header-icon-btn, .ide-status-dot-btn').all()) {
      await expect(control).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(control).toHaveCSS('box-shadow', 'none');
      await expect(control).toHaveCSS('border-top-width', '0px');
    }
    expect(await hairline(header)).toMatchObject({ opacity: '0', height: '1px' });
    await expect(main).toHaveCSS('mask-image', 'none');

    await main.hover();
    await page.mouse.wheel(0, 240);
    await expect.poll(() => main.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    await expect(main).toHaveCSS('mask-image', /18px.*linear-gradient/);
    await expect.poll(() => hairline(header)).toMatchObject({ opacity: '1', height: '1px', color: separator });
    await expectSolidBackdrop(header, main, pageSurface);
    expect(await header.evaluate(element => getComputedStyle(element, '::after').transitionDuration)).toBe('0s');
    await page.getByRole('tab', { name: /Design systems|Дизайн-системы/i }).click();
    await expect.poll(() => main.evaluate(element => element.scrollTop)).toBe(0);
    await expect(main).toHaveCSS('mask-image', 'none');
    await expect.poll(() => hairline(header)).toMatchObject({ opacity: '0' });
  });

  test(`project details expand and fade together in ${theme}`, async ({ design, page }, info) => {
    await page.addInitScript(value => localStorage.setItem('helpra-design-ui-theme', value), theme);
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'no-preference' });
    await page.goto(design.controlOrigin);
    const trigger = page.locator('.project-row-trigger').first();
    const frameSamples = await trigger.evaluate(element => new Promise<{ property: string; duration: string; easing: string; opacity: [number, number, number]; overflow: string }>((resolve, reject) => {
      document.addEventListener('transitionstart', async event => {
        if (!(event.target instanceof HTMLElement) || !event.target.matches('.project-reveal-content') || event.propertyName !== 'opacity') return;
        const style = getComputedStyle(event.target);
        const animation = event.target.getAnimations().find(item => item instanceof CSSTransition && item.transitionProperty === 'opacity');
        if (!animation) { reject(new Error('The card has no animation')); return; }
        const values = { property: style.transitionProperty, duration: style.transitionDuration, easing: style.transitionTimingFunction, overflow: style.overflow };
        animation.pause();
        animation.currentTime = 0;
        const first = Number(style.opacity);
        animation.currentTime = 100;
        const next = Number(style.opacity);
        animation.finish();
        resolve({ ...values, opacity: [first, next, Number(style.opacity)] });
      });
      (element as HTMLElement).click();
    }));
    expect(frameSamples).toEqual({ property: 'opacity', duration: '0.16s', easing: 'linear',
      opacity: [expect.any(Number), expect.any(Number), 1], overflow: 'clip' });
    expect(frameSamples.opacity[0]).toBeLessThan(frameSamples.opacity[1]);
    expect(frameSamples.opacity[1]).toBeLessThan(1);
    await info.attach('fade.json', { body: JSON.stringify(frameSamples), contentType: 'application/json' });
    await trigger.click();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await trigger.click();
    await expect(page.locator('.project-reveal[data-expanded="true"] .project-reveal-content')).toHaveCSS('transition-duration', '0s');
    await expect(page.locator('.project-reveal[data-expanded="true"] .project-reveal-content')).toHaveCSS('opacity', '1');
  });

  test(`canvas header and delayed preview in ${theme}`, async ({ design, page }) => {
    await page.addInitScript(value => localStorage.setItem('helpra-design-ui-theme', value), theme);
    await page.emulateMedia({ colorScheme: theme });
    let releaseFrame = () => {};
    const pending = new Promise<void>(resolve => { releaseFrame = resolve; });
    await page.route(url => url.origin === design.previewOrigin, async route => {
      if (route.request().resourceType() === 'document') await pending;
      await route.continue();
    });

    const loader = page.locator('article.artboard.active .preview-loading');
    try {
      await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`, { waitUntil: 'domcontentloaded' });
      const header = page.locator('.app-header');
      await expect(header).toHaveCSS('background-color', pageSurface);
      await expect(header).toHaveCSS('box-shadow', 'none');
      const logo = header.locator('.brand-home');
      expect(await logo.evaluate(el => getComputedStyle(el).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
      await expect(logo).toHaveCSS('border-top-width', '0px');
      await expect(logo).toHaveCSS('box-shadow', 'none');
      const review = header.locator('.header-approvals-btn');
      await expect(review).toHaveAttribute('aria-expanded', 'false');
      await expect(review.locator('.header-approvals-count')).toHaveCount(0);
      await expect(review).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(review).toHaveCSS('border-top-width', '0px');
      const surfaces = [
        header.locator('.header-comment-control'), ...await header.locator('.header-comment-control > button').all(),
        header.locator('.export-menu-control > button'),
      ];
      for (const surface of surfaces) {
        await expect(surface).toHaveCSS('background-color', toolbarSurface);
        await expect(surface).toHaveCSS('border-top-width', '0px');
      }
      const breadcrumb = page.getByTestId('canvas-breadcrumb');
      await expect(breadcrumb).toHaveCSS('background-color', toolbarSurface);
      await expectCompactPopup(breadcrumb, theme, 'lift');
      for (const surface of [page.locator('.editor-tools'), page.locator('.zoom-control')]) {
        await expect(surface).toHaveCSS('background-color', toolbarSurface);
        await expectCompactPopup(surface, theme, 'lift');
      }
      const project = header.locator('.project-switch');
      for (const control of [project, project.locator('.project-name-button'), project.locator('.project-menu-toggle')]) {
        await expect(control).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await expect(control).toHaveCSS('box-shadow', 'none');
        await expect(control).toHaveCSS('border-left-width', '0px');
      }
      await expect(project.locator('.chooser-chevron')).toHaveCSS('color',
        theme === 'dark' ? 'rgb(211, 109, 87)' : 'rgb(201, 116, 84)');
      await expect(header.locator('.header-comment-control .header-split-arrow')).toHaveCSS('border-left-width', '1px');
      expect(await hairline(header)).toMatchObject({ opacity: '1', height: '1px', color: separator });
      await expect(page.locator('.workspace')).toHaveCSS('mask-image', /18px.*linear-gradient/);
      await expect(loader).toBeVisible();
      const colors = await loader.evaluate(element => {
        const ownBackground = getComputedStyle(element).backgroundColor;
        const stack = element.closest('.preview-stack');
        const background = stack && ownBackground === 'rgba(0, 0, 0, 0)'
          ? getComputedStyle(stack, '::before').backgroundColor : ownBackground;
        return {
          background,
          label: getComputedStyle(element.querySelector('span') ?? element).color,
          icon: getComputedStyle(element.querySelector('svg') ?? element).stroke,
        };
      });
      const bg = luminance(colors.background);
      for (const foreground of [colors.label, colors.icon]) {
        const ink = luminance(foreground);
        expect((Math.max(ink, bg) + 0.05) / (Math.min(ink, bg) + 0.05)).toBeGreaterThanOrEqual(4.5);
      }
    } finally {
      releaseFrame();
    }
    await expect(loader).toHaveCount(0);
    const canvas = page.locator('.workspace');
    await expect(canvas).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(page.locator('.workspace-area')).toHaveCSS('background-color', pageSurface);
    const dots = page.getByTestId('toggle-dot-grid');
    await expect(dots).toHaveAttribute('aria-pressed', 'true');
    await dots.click();
    await expect(dots).toHaveAttribute('aria-pressed', 'false');
    await expect(canvas).toHaveCSS('mask-image', /18px.*linear-gradient/);
    await expectSolidBackdrop(page.locator('.app-header'), canvas, pageSurface);
  });
}
