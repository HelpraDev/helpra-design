import { randomUUID } from 'node:crypto';
import { test, expect } from './fixture.js';
import { applySchema } from './schemas.js';

test.use({
  viewport: { width: 1200, height: 680 },
  launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] },
});

test('a long canvas navigator has a thin thumb and a transparent track without arrows in both themes', async ({ design, page }, info) => {
  let revision = design.contentRevision;
  for (let number = 2; number <= 24; number++) {
    const result = await design.client.operation('design_mutate_topology', {
      workingCopyId: design.workingCopyId, operationId: randomUUID(), expectedRevision: revision,
      kind: 'create', entity: 'page', parentId: 'canvas-landing', value: { name: `Page ${number}` },
    }, applySchema);
    revision = result.contentRevision;
  }

  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`);
  await page.locator('.canvas-breadcrumb-trigger').click();
  const panel = page.getByTestId('canvas-nav-panel');
  const scroll = panel.locator('.canvas-nav-scroll');
  await expect(panel.locator('.canvas-nav-page-row')).toHaveCount(24);
  const hairline = () => panel.locator('.canvas-nav-head').evaluate(element =>
    getComputedStyle(element, '::after').opacity,
  );
  await expect(scroll).not.toHaveAttribute('data-content-above');
  await expect(scroll).toHaveAttribute('data-content-below', '');
  await expect(scroll).toHaveCSS('mask-image', /28px.*linear-gradient/);
  expect(await hairline()).toBe('0');
  const thumbs = [];
  for (const theme of ['dark', 'light']) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await page.mouse.move(0, 0);
    const appearance = await scroll.evaluate(element => {
      const style = getComputedStyle(element);
      const part = (name: string) => getComputedStyle(element, `::-webkit-scrollbar${name}`);
      const track = (name: string) => {
        const surface = part(name);
        return [surface.backgroundColor, surface.borderTopWidth, surface.boxShadow];
      };
      const button = part('-button');
      return {
        track: track('-track'), trackPiece: track('-track-piece'), corner: part('-corner').backgroundColor,
        button: [button.display, button.width, button.height, button.backgroundColor],
        thumb: part('-thumb').backgroundColor, thumbRadius: part('-thumb').borderTopLeftRadius,
        standard: [style.scrollbarWidth, style.scrollbarColor],
        gutter: Math.round(element.getBoundingClientRect().width) - element.clientWidth,
        overflow: element.scrollHeight - element.clientHeight,
      };
    });
    const transparent = 'rgba(0, 0, 0, 0)';
    expect(appearance.overflow).toBeGreaterThan(0);
    expect(appearance).toMatchObject({
      gutter: 6, standard: ['auto', 'auto'], thumbRadius: '999px',
      track: [transparent, '0px', 'none'], trackPiece: [transparent, '0px', 'none'],
      corner: transparent, button: ['none', '0px', '0px', transparent],
    });
    expect(appearance.thumb).not.toBe(transparent);
    thumbs.push(appearance.thumb);
    await panel.screenshot({ path: info.outputPath(`canvas-nav-scrollbar-${theme}.png`) });
  }
  expect(thumbs[0]).not.toBe(thumbs[1]);

  await scroll.hover();
  await page.mouse.wheel(0, 250);
  await expect.poll(() => scroll.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  await expect(scroll).toHaveCSS('mask-image', /18px.*28px.*linear-gradient/);
  await expect.poll(hairline).toBe('1');

  await scroll.evaluate(element => element.scrollTop = element.scrollHeight);
  await expect(scroll).not.toHaveAttribute('data-content-below');
  await expect(scroll).toHaveCSS('mask-image', /18px.*linear-gradient/);

  await scroll.evaluate(element => {
    const height = element.scrollHeight;
    element.scrollTop = 0;
    element.style.flex = 'none';
    element.style.height = `${height - 1}px`;
  });
  await expect.poll(() => scroll.evaluate(element => element.scrollHeight - element.clientHeight)).toBe(1);
  await expect(scroll).toHaveAttribute('data-content-below', '');
  await expect(scroll).toHaveCSS('mask-image', /28px.*linear-gradient/);

  await scroll.evaluate(element => { element.style.height = `${element.scrollHeight}px`; });
  await expect(scroll).toHaveCSS('mask-image', 'none');
  await expect.poll(hairline).toBe('0');
});
