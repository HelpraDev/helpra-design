import { test, expect } from './fixture.js';

test('Home and editor show one themed, keyboard-accessible tooltip without native titles', async ({ page, design }) => {
  await page.route('**/api/agent-targets', route => route.fulfill({
    json: { ok: true, data: { status: 'none', activeIdeTargets: [], selectedIdeId: null } },
  }));
  await page.goto(design.controlOrigin);
  const ide = page.getByTestId('ide-status-indicator');
  const tooltip = page.getByRole('tooltip');
  await expect(ide).toHaveAccessibleName('IDE не обнаружены');
  await expect(page.locator('[title]')).toHaveCount(0);
  for (const theme of ['dark', 'light']) {
    await page.locator('html').evaluate((root, value) => { root.dataset.theme = value; }, theme);
    await ide.hover();
    await expect(tooltip).toHaveText('IDE не обнаружены');
    await expect(tooltip).toHaveCSS('border-radius', '8px');
    await expect(tooltip).toHaveCSS('font-size', '12px');
    await expect(tooltip).toHaveCSS('padding', '6px 10px');
    expect(await tooltip.evaluate(element => {
      const sample = document.createElement('div');
      sample.style.backgroundColor = 'var(--float-bg)';
      document.body.append(sample);
      const match = getComputedStyle(element).backgroundColor === getComputedStyle(sample).backgroundColor;
      sample.remove();
      return match;
    })).toBe(true);
    await page.mouse.move(8, 180);
    await expect(tooltip).toHaveCount(0);
  }

  await page.keyboard.press('Tab');
  await ide.focus();
  await expect(tooltip).toHaveText('IDE не обнаружены');
  await expect(ide).toHaveAttribute('aria-describedby', (await tooltip.getAttribute('id')) ?? '');
  await page.keyboard.press('Escape');
  await expect(tooltip).toHaveCount(0);
  await expect(ide).toBeFocused();
  await expect(ide).not.toHaveAttribute('aria-describedby');

  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`);
  const add = page.getByTestId('tool-add-artboard');
  await expect(add).toBeVisible();
  await expect(page.locator('[title]')).toHaveCount(0);
  const label = await add.getAttribute('data-tooltip');
  if (!label) throw new Error('Editor add tool is missing its tooltip');
  await add.hover();
  await expect(tooltip).toHaveText(label);
  const [help, button] = await Promise.all([tooltip.boundingBox(), add.boundingBox()]);
  if (!help || !button) throw new Error('Missing tooltip or toolbar bounds');
  expect(help.y + help.height).toBeLessThan(button.y);
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('Missing test viewport');
  expect(help.x).toBeGreaterThanOrEqual(8);
  expect(help.x + help.width).toBeLessThanOrEqual(viewport.width - 8);
});
