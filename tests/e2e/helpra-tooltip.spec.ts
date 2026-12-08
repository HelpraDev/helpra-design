import { test, expect } from './fixture.js';
import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';

for (const theme of ['dark', 'light'] as const) {
  test(`hovered tooltip follows updated and removed labels in ${theme}`, async ({ page, design }) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`);
    const tool = page.getByTestId('tool-add-artboard');
    const tip = page.getByRole('tooltip');
    const label = await tool.getAttribute('data-tooltip');
    expect(label).toBeTruthy();
    await tool.hover();
    await expect(tip).toHaveText(label ?? '');

    await tool.evaluate(element => element.setAttribute('data-tooltip', 'New artboard label'));
    await expect(tip).toHaveText('New artboard label');
    await expect(tool).toHaveAccessibleDescription('New artboard label');
    await tool.evaluate(element => element.removeAttribute('data-tooltip'));
    await expect(tip).toHaveCount(0);
    await expect(tool).not.toHaveAttribute('aria-describedby', /helpra-tooltip-/);
  });
}

test('Home shows the keyboard-accessible bridge command and the editor keeps themed tooltips without native titles', async ({ page, design }) => {
  await page.route('**/api/ide-status', route => route.fulfill({
    json: { ok: true, data: [] },
  }));
  await page.goto(design.controlOrigin);
  const ide = page.getByTestId('ide-status-indicator');
  const tooltip = page.getByRole('tooltip');
  const bridge = page.getByTestId('ide-picker-popover');
  await expect(ide).toHaveAccessibleName('IDE не подключена');
  await expect(page.locator('[title]:not([title=""])')).toHaveCount(0);
  for (const theme of ['dark', 'light'] as const) {
    await page.locator('html').evaluate((root, value) => { root.dataset.theme = value; }, theme);
    await ide.hover();
    await expect(bridge.getByText('helpra-design bridge', { exact: true })).toBeVisible();
    await expect(bridge).toHaveCSS('border-radius', '10px');
    await expectCompactPopup(bridge, theme);
    expect(await bridge.evaluate(element => {
      const sample = document.createElement('div');
      sample.style.backgroundColor = 'var(--card-bg)';
      document.body.append(sample);
      const match = getComputedStyle(element).backgroundColor === getComputedStyle(sample).backgroundColor;
      sample.remove();
      return match;
    })).toBe(true);
    await page.mouse.move(8, 180);
    await expect(bridge).toHaveCount(0);
  }

  await page.keyboard.press('Tab');
  await ide.focus();
  await expect(bridge).toContainText('Активные IDE не найдены');
  await expect(ide).toHaveAttribute('aria-controls', (await bridge.getAttribute('id')) ?? '');
  await page.keyboard.press('Escape');
  await expect(bridge).toHaveCount(0);
  await expect(ide).toBeFocused();

  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`);
  const add = page.getByTestId('tool-add-artboard');
  await expect(add).toBeVisible();
  await expect(page.locator('[title]:not([title=""])')).toHaveCount(0);
  const label = await add.getAttribute('data-tooltip');
  if (!label) throw new Error('Editor add tool is missing its tooltip');
  for (const theme of ['dark', 'light'] as const) {
    await page.locator('html').evaluate((root, value) => { root.dataset.theme = value; }, theme);
    await add.hover();
    await expect(tooltip).toHaveText(label);
    await expectCompactPopup(tooltip, theme, 'lift');
  }
  const [help, button] = await Promise.all([tooltip.boundingBox(), add.boundingBox()]);
  if (!help || !button) throw new Error('Missing tooltip or toolbar bounds');
  expect(help.y + help.height).toBeLessThan(button.y);
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('Missing test viewport');
  expect(help.x).toBeGreaterThanOrEqual(8);
  expect(help.x + help.width).toBeLessThanOrEqual(viewport.width - 8);
});
