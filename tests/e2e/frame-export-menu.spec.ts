import type { Page } from '@playwright/test';
import { z } from 'zod';
import { expect, test, type DesignScenario } from './fixture.js';

const artboardId = 'artboard-landing-desktop';
const exportEndpoint = '**/api/operations/design_export';

async function openExportMenu(page: Page, design: DesignScenario) {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
  const frame = page.locator(`article[data-artboard-id="${artboardId}"]`);
  await expect(frame.locator('[data-preview-layer="current"]')).toBeVisible();
  await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
  await frame.locator('.frame-title').press('Shift+Digit1');
  const trigger = frame.getByRole('button', { name: 'Экспорт макета', exact: true });
  await trigger.press('Enter');
  const menu = page.getByTestId('frame-export-menu');
  await expect(menu.getByRole('menuitem').first()).toBeFocused();
  return { frame, menu, trigger };
}

test('frame export keeps the focused item during a live canvas update', async ({ page, design }) => {
  const { frame, menu } = await openExportMenu(page, design);
  await page.keyboard.press('End');
  const html = menu.getByRole('menuitem', { name: 'HTML / CSS (.zip)', exact: true });
  await expect(html).toBeFocused();
  await design.client.operation('design_set_artboard_approval', {
    workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision,
    artboardIds: [artboardId], status: 'approved',
  }, z.object({ reviewSequence: z.number() }));
  await expect(frame.locator('.artboard-approval-chip')).toHaveAttribute('data-approval-status', 'approved');
  await expect(html).toBeFocused();
});

for (const key of ['Enter', 'Space'] as const) {
  test(`frame export keeps focus after delayed failure triggered by ${key}`, async ({ page, design }) => {
    const { menu, trigger } = await openExportMenu(page, design);
    let fail = () => {};
    const pending = new Promise<void>(resolve => { fail = resolve; });
    await page.route(exportEndpoint, async route => {
      await pending;
      await route.fulfill({ status: 503, json: { ok: false, error: { code: 'service_unavailable', message: 'Export temporarily unavailable' } } });
    });
    const items = menu.getByRole('menuitem');
    await page.keyboard.press('End');
    const html = items.last();
    try {
      const requested = page.waitForRequest(exportEndpoint);
      await page.keyboard.press(key);
      expect((await requested).postDataJSON()).toMatchObject({ format: 'html' });
      await expect(menu).toHaveAttribute('aria-busy', 'true');
      const focusWhileBusy = await html.evaluate(item => item === document.activeElement);
      await expect(html).toBeDisabled();
      fail();
      await expect(menu).toContainText('Export temporarily unavailable');
      await expect(html).toBeEnabled();
      await expect(html).toBeFocused();
      expect(focusWhileBusy).toBe(true);
      await page.keyboard.press('ArrowDown');
      await expect(items.first()).toBeFocused();
      await page.keyboard.press('ArrowUp');
      await expect(html).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(menu).toHaveCount(0);
      await expect(trigger).toBeFocused();
    } finally {
      fail();
    }
  });
}
