import type { Page } from '@playwright/test';
import { expect, type DesignScenario } from './fixture.js';

export const desktopId = 'artboard-landing-desktop';
export const mobileId = 'artboard-landing-mobile';

export async function openCanvas(page: Page, design: DesignScenario, artboardId = desktopId) {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
  const frame = page.locator(`article[data-artboard-id="${artboardId}"]`);
  await expect(frame).toHaveClass(/\bactive\b/);
  await expect(page.getByLabel('Ключ доступа', { exact: true })).toHaveCount(0);
  await expect(frame.locator('iframe')).toHaveCount(1);
  await expect(frame.locator('.preview-loading')).toHaveCount(0);
  return frame;
}
