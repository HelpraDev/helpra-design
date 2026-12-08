import { expect, test, type Locator } from '@playwright/test';

test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

async function expectScrollbar(element: Locator) {
  await expect(element).toBeVisible();
  await expect.poll(() => element.evaluate(node => ({
    overflow: node.scrollHeight > node.clientHeight,
    gutter: Math.round(node.getBoundingClientRect().width) - node.clientWidth,
    width: getComputedStyle(node).scrollbarWidth,
    color: getComputedStyle(node).scrollbarColor,
    track: getComputedStyle(node, '::-webkit-scrollbar-track').backgroundColor,
    button: getComputedStyle(node, '::-webkit-scrollbar-button').display,
  }))).toEqual({
    overflow: true, gutter: 12, width: 'auto', color: 'auto',
    track: 'rgba(0, 0, 0, 0)', button: 'none',
  });
}

test('the landing page and its sandbox preview share the transparent arrowless scrollbar', async ({ page }) => {
  await page.goto('/landing.html');
  await expectScrollbar(page.locator('.site-scroll'));
  const centeredAt = await page.locator('.landing-hero').evaluate(node => {
    const box = node.getBoundingClientRect();
    return box.left + box.width / 2 - window.innerWidth / 2;
  });
  expect(Math.abs(centeredAt)).toBeLessThan(0.5);

  await page.goto('/');
  await page.getByRole('button', { name: 'Explore demo' }).click();
  const preview = page.locator('article[data-artboard-id="landing"]').frameLocator('iframe');
  await expectScrollbar(preview.locator('.site-scroll'));
});

test('the canvas navigator fades its content at the available scroll edges', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 410 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Explore demo' }).click();
  await page.locator('.canvas-breadcrumb-trigger').click();
  const panel = page.getByTestId('canvas-nav-panel');
  await panel.getByRole('button', { name: 'Admin', exact: true }).click();
  const scroller = panel.locator('.canvas-nav-scroll');
  const hairline = () => panel.locator('.canvas-nav-head').evaluate(node => getComputedStyle(node, '::after').opacity);
  await expect(scroller).not.toHaveAttribute('data-content-above');
  await expect(scroller).toHaveAttribute('data-content-below', '');
  await expect(scroller).toHaveCSS('mask-image', /28px.*linear-gradient/);
  await expect.poll(hairline).toBe('0');
  await scroller.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await expect(scroller).toHaveAttribute('data-content-above', '');
  await expect(scroller).not.toHaveAttribute('data-content-below');
  await expect(scroller).toHaveCSS('mask-image', /18px.*linear-gradient/);
  const keepScrollbarOpaque = await scroller.evaluate(node => {
    const size = getComputedStyle(node).maskSize.split(',').at(-1)?.trim();
    return size === `${Math.round(node.getBoundingClientRect().width) - node.clientWidth}px 100%`;
  });
  expect(keepScrollbarOpaque).toBe(true);
  await expect.poll(hairline).toBe('1');
  await scroller.evaluate(node => { node.scrollTop = 0; });
  await expect(scroller).not.toHaveAttribute('data-content-above');
  await expect(scroller).toHaveAttribute('data-content-below', '');
  await expect.poll(hairline).toBe('0');
});

test('the Home hairline and mask follow the central scroll position', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 330 });
  await page.goto('/?view=home');
  await page.getByRole('button', { name: 'Explore demo' }).click();
  const scroller = page.locator('.home-main');
  const header = page.locator('.home-topbar');
  const hairline = () => header.evaluate(node => {
    const style = getComputedStyle(node, '::after');
    return { opacity: style.opacity, height: style.height, duration: style.transitionDuration };
  });
  await expect(scroller).not.toHaveAttribute('data-content-above');
  await expect.poll(hairline).toMatchObject({ opacity: '0', height: '1px', duration: '0.12s' });
  await scroller.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await expect(scroller).toHaveAttribute('data-content-above', '');
  await expect(scroller).toHaveCSS('mask-image', /18px.*linear-gradient/);
  await expect.poll(hairline).toMatchObject({ opacity: '1' });
  await scroller.evaluate(node => { node.scrollTop = 0; });
  await expect(scroller).not.toHaveAttribute('data-content-above');
  await expect(scroller).toHaveCSS('mask-image', 'none');
  await expect.poll(hairline).toMatchObject({ opacity: '0' });
});
