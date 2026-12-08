import { expect, type Locator, type Page } from '@playwright/test';
import { join } from 'node:path';

export async function captureCanvasNavigation(page: Page, name: string) {
  const directory = process.env.HELPRA_CANVAS_NAV_SCREENSHOT_DIR;
  if (directory) await page.screenshot({ path: join(directory, `${name}.png`) });
}

async function box(locator: Locator) {
  const bounds = await locator.boundingBox();
  if (!bounds) throw new Error(`No bounds for ${locator}`);
  return { ...bounds, right: bounds.x + bounds.width, bottom: bounds.y + bounds.height };
}

async function expectBorderless(control: Locator) {
  for (const side of ['top', 'right', 'bottom', 'left']) {
    await expect(control).toHaveCSS(`border-${side}-width`, '0px');
  }
}

async function expectChevron(trigger: Locator) {
  const chevron = trigger.locator('.chooser-chevron');
  await expect(chevron).toHaveCSS('color', await tokenValue(trigger, 'color', '--copper'));
  const [control, icon] = await Promise.all([box(trigger), box(chevron)]);
  expect(icon.x).toBeGreaterThan(control.x);
  expect(icon.right).toBeLessThan(control.right);
  expect(icon.y).toBeGreaterThan(control.y);
  expect(icon.bottom).toBeLessThan(control.bottom);
  return icon;
}

function tokenValue(control: Locator, property: string, token: string) {
  return control.evaluate((element, { property, token }) => {
    const probe = document.createElement('span');
    probe.style.setProperty(property, `var(${token})`);
    element.append(probe);
    const value = getComputedStyle(probe).getPropertyValue(property);
    probe.remove();
    return value;
  }, { property, token });
}

export async function expectCanvasSelectorLayout(page: Page) {
  const panel = page.getByTestId('canvas-nav-panel');
  const selector = panel.locator('.canvas-nav-switch');
  await page.mouse.move(0, 0);
  await expect(selector).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(selector).toHaveCSS('box-shadow', 'none');
  await expectBorderless(selector);
  const chevron = await expectChevron(selector);
  const label = await box(selector.locator('.truncate'));
  expect(chevron.x - label.right).toBe(8);
  const following = panel.locator('.canvas-rename-trigger, .canvas-nav-head > .button').first();
  expect((await box(selector)).right).toBeLessThanOrEqual((await box(following)).x);
}

export async function expectCanvasNavigationLayout(page: Page, desktop = true) {
  const breadcrumb = page.getByTestId('canvas-breadcrumb');
  const trigger = breadcrumb.getByRole('button');
  const panel = page.getByTestId('canvas-nav-panel');
  const toolbar = page.locator('.zoom-control');

  await expect(breadcrumb).toBeVisible();
  await expect(panel).toBeHidden();
  await page.mouse.move(0, 0);
  await expectBorderless(breadcrumb);
  await expectBorderless(trigger);
  await expect(breadcrumb).toHaveCSS('box-shadow', await tokenValue(breadcrumb, 'box-shadow', '--shadow-lift'));
  await expect(breadcrumb).toHaveCSS('background-color', await tokenValue(breadcrumb, 'background-color', '--canvas-toolbar-surface'));
  await expect(breadcrumb).toHaveCSS('border-radius', '13px');
  await expect(trigger).toHaveCSS('font-size', '12px');
  const chevron = await expectChevron(trigger);

  const collapsed = await box(breadcrumb);
  const rightTools = await box(toolbar);
  expect(collapsed.height).toBe(36);
  expect(collapsed.height).toBe(rightTools.height);
  expect(collapsed.y).toBe(rightTools.y);
  expect(collapsed.right).toBeLessThan(rightTools.x);
  expect(collapsed.x).toBeGreaterThanOrEqual(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()?.width);

  await trigger.click();
  await expect(panel).toBeVisible();
  await expect.poll(() => box(breadcrumb)).toEqual(collapsed);
  await expect.poll(async () => (await box(panel)).x).toBe(collapsed.x);
  const opened = await box(panel);
  expect(opened.y - collapsed.bottom).toBe(8);
  if (desktop) {
    expect(collapsed.x).toBe(16);
    expect(collapsed.width).toBe(272);
    expect(collapsed.right - chevron.right).toBe(16);
    expect(opened.width).toBe(collapsed.width);
    expect(opened.right).toBe(collapsed.right);
  }
  await expectCanvasSelectorLayout(page);
}

export async function expectCanvasNavigationStates(page: Page) {
  const trigger = page.getByTestId('canvas-breadcrumb').getByRole('button');
  const selector = page.getByTestId('canvas-nav-panel').locator('.canvas-nav-switch');
  const rest = 'rgba(0, 0, 0, 0)';
  const hover = await tokenValue(selector, 'background-color', '--selectable-row-hover-bg');

  await selector.hover();
  await expect(selector).toHaveCSS('background-color', hover);
  await selector.click();
  const menu = page.locator('.canvas-switch-menu');
  await expect(menu).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(selector).toHaveCSS('background-color', hover);
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(selector).toHaveCSS('background-color', rest);
  await expect(selector).toBeFocused();

  for (const control of [selector, trigger]) {
    await control.focus();
    await expect(control).toHaveCSS('outline-width', '1px');
    await expect(control).toHaveCSS('outline-color', await tokenValue(control, 'color', '--focus-ring'));
    await expect(control).toHaveCSS('box-shadow', 'none');
    await expectBorderless(control);
  }
}
