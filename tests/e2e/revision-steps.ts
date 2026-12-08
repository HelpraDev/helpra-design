import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';
import { listArtboardApprovalsOutputSchema } from '../../src/contracts/artboard-approval.js';
import { alpha } from '../fixtures/t3code.js';
import { canvasUrl, desktopBoard, t3Target } from './agent-delivery-steps.js';
import { expect, type DesignScenario } from './fixture.js';

export const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1cAAAAASUVORK5CYII=', 'base64');
export const otherBoard = 'artboard-landing-mobile';

export async function openReview(page: Page, design: DesignScenario, theme = 'dark', locale: 'ru' | 'en' = 'ru') {
  await page.addInitScript(({ theme, locale }) => {
    localStorage.setItem('helpra-design-ui-theme', theme);
    localStorage.setItem('helpra.ui.language', locale);
  }, { theme, locale });
  await page.goto(canvasUrl(design));
  await expect(page.locator('article.active iframe')).toBeVisible();
  await page.getByRole('button', { name: locale === 'ru' ? 'На одобрение' : 'Review', exact: true }).click();
  const panel = page.getByRole('complementary', { name: locale === 'ru' ? 'Ревью макетов' : 'Artboard review' });
  const name = locale === 'ru' ? 'На переделку' : 'Needs rework';
  return { panel, form: panel.getByRole('form', { name }), open: () => panel.getByRole('button', { name, exact: true }).click() };
}

export async function chooseRevisionAgent(form: Locator) {
  const picker = form.page().getByTestId('agent-target-picker');
  await form.getByRole('button', { name: 'Выбрать тред' }).click();
  await t3Target(picker, alpha).click();
  await expect(picker).toBeHidden();
  await expect(form.getByRole('button', { name: 'Отправить', exact: true })).toBeVisible();
}

export async function savedRevision(design: DesignScenario) {
  const response = await design.client.operation('design_list_artboard_approvals',
    { workingCopyId: design.workingCopyId }, listArtboardApprovalsOutputSchema);
  return response.artboards.find(item => item.artboardId === desktopBoard)?.approval;
}

export async function boardDiscussions(design: DesignScenario) {
  const response = await design.client.operation('design_list_comments', { workingCopyId: design.workingCopyId },
    z.object({ threads: z.array(z.object({ thread: z.object({ target: z.object({ artboardId: z.string() }) }) })) }));
  return response.threads.filter(({ thread }) => thread.target.artboardId === desktopBoard);
}

export function options(form: Locator) {
  return form.getByRole('button', { name: 'Способ отправки' });
}

export async function chooseMode(form: Locator, label: string) {
  await options(form).click();
  await form.page().getByRole('menuitemradio', { name: label, exact: true }).click();
}
