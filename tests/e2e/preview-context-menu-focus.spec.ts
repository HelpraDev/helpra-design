import type { Locator, Page } from '@playwright/test';
import { setCanvasPreferences } from '../ui/canvas-multiselect-browser.js';
import { canvasUrl, desktopBoard } from './agent-delivery-steps.js';
import { expect, fileChange, test } from './fixture.js';
import { applySchema } from './schemas.js';

async function blankCanvasPoint(workspace: Locator) {
  return workspace.evaluate(surface => {
    const { left, top, height } = surface.getBoundingClientRect();
    for (const y of [top + 12, top + height / 2, top + height - 20]) {
      const x = left + 12;
      const hit = document.elementFromPoint(x, y);
      if (hit && surface.contains(hit) && !hit.closest('.artboard, [data-canvas-overlay], button')) return { x, y };
    }
    throw new Error('Missing blank canvas point');
  });
}

async function tabToPreviewAction(page: Page, title: Locator, action: Locator) {
  await title.focus();
  for (let tab = 0; tab < 20 && !await action.evaluate(button => button === document.activeElement); tab++) {
    await page.keyboard.press('Tab');
  }
  await expect(action).toBeFocused();
}

for (const theme of ['dark', 'light'] as const) {
  for (const language of ['ru', 'en'] as const) {
    test(`restores artboard focus after preview context menu dismissal in ${theme} ${language}`, async ({ page, design }) => {
      await setCanvasPreferences(page, theme, language);
      await page.goto(canvasUrl(design));
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const frame = page.locator(`article[data-artboard-id="${desktopBoard}"]`);
      const title = frame.locator('.frame-title');
      const preview = frame.locator('[data-preview-layer="current"] iframe').contentFrame();
      const text = preview.locator('.eyebrow').first();
      const select = page.getByRole('button', { name: language === 'ru' ? 'Инспектор' : 'Select', exact: true });
      const workspace = page.locator('.workspace');
      await expect(workspace).not.toHaveAttribute('data-canvas-opening');

      const blank = await blankCanvasPoint(workspace);
      const menu = page.getByTestId('helpra-context-menu');
      await select.focus();
      const openFromPreview = async () => {
        await page.keyboard.press('Shift');
        await text.click({ button: 'right' });
        await expect(menu).toHaveAccessibleName('landing desktop');
        await expect(menu).toBeFocused();
        await expect(menu).toHaveCSS('outline-style', 'none');
        await expect(menu).toHaveCSS('border-top-width', '0px');
      };

      await openFromPreview();
      await page.mouse.click(blank.x, blank.y);
      await expect(menu).toBeHidden();
      await expect(title).toBeFocused();

      await openFromPreview();
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
      await expect(title).toBeFocused();

      await openFromPreview();
      await select.locator('svg').click();
      await expect(menu).toBeHidden();
      await expect(select).toBeFocused();

      const action = preview.getByRole('button', { name: 'Start your workspace', exact: true });
      await tabToPreviewAction(page, title, action);
      await page.keyboard.press('Shift+F10');
      await expect(menu).toHaveAccessibleName('landing desktop');
      await expect(menu).toBeFocused();
      await expect(menu).toHaveCSS('outline-style', 'solid');
      await expect(menu).toHaveCSS('outline-width', '1px');
      await expect(menu).toHaveCSS('outline-color', theme === 'dark' ? 'rgb(158, 146, 139)' : 'rgb(130, 120, 115)');
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
      await expect(title).toBeFocused();
    });
  }
}

test('restores or preserves focus after dismissing an editable preview menu and allows paste', async ({ page, design }) => {
  const field = '<input aria-label="Preview text field" style="position:fixed;left:64px;top:90px;z-index:10" value="before">';
  const change = await fileChange(design.projectRoot, 'src/landing.html', source => source.replace('</body>', field + '</body>'));
  await design.client.operation('design_apply_changes', {
    workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision,
    operationId: 'preview-focus-field', changeScope: { kind: 'project' }, changes: [change],
  }, applySchema);
  await page.goto(canvasUrl(design));
  const workspace = page.locator('.workspace');
  await expect(workspace).not.toHaveAttribute('data-canvas-opening');
  const frame = page.locator(`article[data-artboard-id="${desktopBoard}"]`);
  const title = frame.locator('.frame-title');
  const input = frame.locator('[data-preview-layer="current"] iframe').contentFrame().getByRole('textbox', { name: 'Preview text field' });
  const select = page.getByRole('button', { name: 'Инспектор', exact: true });
  const menu = page.getByTestId('helpra-context-menu');
  const open = async () => {
    await input.click({ button: 'right' });
    await expect(menu).toHaveAccessibleName('Текст');
    await expect(menu).toBeFocused();
    await expect(menu).toHaveCSS('outline-style', 'none');
  };

  const blank = await blankCanvasPoint(workspace);
  await open();
  await page.mouse.click(blank.x, blank.y);
  await expect(menu).toBeHidden();
  await expect.soft(title).toBeFocused({ timeout: 2000 });

  await open();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect.soft(title).toBeFocused({ timeout: 2000 });

  await open();
  await select.locator('svg').click();
  await expect(menu).toBeHidden();
  await expect(select).toBeFocused();

  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: async () => 'pasted' },
    });
  });
  await input.fill('');
  await open();
  await menu.getByRole('menuitem', { name: /^Вставить/ }).click();
  await expect(input).toHaveValue('pasted');
});

test('opens the keyboard context menu on the first Shift+F10 after a preview right drag', async ({ page, design }) => {
  await page.goto(canvasUrl(design));
  await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
  const frame = page.locator(`article[data-artboard-id="${desktopBoard}"]`);
  const preview = frame.locator('[data-preview-layer="current"] iframe').contentFrame();
  const text = preview.locator('.eyebrow').first();
  const title = frame.locator('.frame-title');
  const action = preview.getByRole('button', { name: 'Start your workspace', exact: true });
  const menu = page.getByTestId('helpra-context-menu');
  const camera = page.locator('.canvas-space');
  await expect(text).toBeVisible();
  const start = await text.boundingBox();
  if (!start) throw new Error('Missing preview drag point');
  const x = start.x + 20;
  const y = start.y + 6;
  const before = await camera.getAttribute('style');
  await page.mouse.move(x, y);
  await page.mouse.down({ button: 'right' });
  try {
    await page.mouse.move(x + 45, y + 32, { steps: 5 });
    await expect(camera).not.toHaveAttribute('style', before ?? '');
    await expect(menu).toBeHidden();
  } finally {
    await page.mouse.up({ button: 'right' });
  }
  await expect(menu).toBeHidden();

  await tabToPreviewAction(page, title, action);
  await page.keyboard.press('Shift+F10');
  await expect(menu).toHaveAccessibleName('landing desktop', { timeout: 2000 });
  await expect(menu).toBeFocused();
  await expect(menu).toHaveCSS('outline-style', 'solid');
  await expect(menu).toHaveCSS('outline-width', '1px');
  await expect(menu).toHaveCSS('outline-color', 'rgb(158, 146, 139)');
});
