import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { test, expect } from './fixture.js';
import { chooseLanguage } from '../ui/language-dropdown.js';

const cyrillic = /[А-Яа-яЁё]/u;

async function expectEnglishChrome(page: Page) {
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  const visibleCopy = await page.evaluate(() => {
    const labels = [...document.querySelectorAll<HTMLElement>('[aria-label], [data-tooltip], [placeholder], [alt]')]
      .filter(node => node.getClientRects().length && !node.closest('[hidden], [inert]') && getComputedStyle(node).visibility === 'visible')
      .flatMap(node => ['aria-label', 'data-tooltip', 'placeholder', 'alt'].map(attribute => node.getAttribute(attribute) ?? ''));
    return [document.body.innerText, ...labels].join('\n');
  });
  expect(visibleCopy.match(cyrillic)).toBeNull();
}

test('English covers navigation, dialogs, editor tools, review and contextual actions', async ({ page, design }) => {
  await page.goto(design.controlOrigin);
  await chooseLanguage(page, 'English');
  await expect(page.getByRole('heading', { name: 'Your projects' })).toBeVisible();
  await expectEnglishChrome(page);
  await page.getByTestId('home-mcp-settings-btn').click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expectEnglishChrome(page);
  await page.keyboard.press('Escape');
  const copy = page.locator(`[data-working-copy-id="${design.workingCopyId}"]`);
  await copy.hover();
  await copy.getByRole('button', { name: /Edit project/ }).click();
  await expectEnglishChrome(page);
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();

  const approval = await design.client.request('/api/operations/design_set_artboard_approval', {
    workingCopyId: design.workingCopyId, artboardId: 'artboard-landing-desktop', status: 'pending_approval',
    expectedRevision: design.contentRevision,
  });
  expect(approval.ok).toBe(true);
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`);
  const board = page.locator('.artboard.active');
  await expect(board.locator('iframe')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Move artboards' })).toBeVisible();
  await page.getByRole('button', { name: 'Review', exact: true }).click();
  const review = page.getByRole('complementary', { name: 'Artboard review' });
  await expect(review).toBeVisible();
  await expect(review).toContainText('Awaiting approval');
  await expect(review.locator('time').first()).toHaveText('now');
  await expectEnglishChrome(page);
  await review.getByRole('button', { name: 'Close review panel' }).click();
  await board.locator('.artboard-approval-chip').click();
  await expect(page.getByRole('dialog', { name: 'Artboard approval status' })).toBeVisible();
  await expectEnglishChrome(page);
  await page.keyboard.press('Escape');
  await board.locator('.frame-title').click({ button: 'right' });
  const menu = page.getByTestId('helpra-context-menu');
  await expect(menu.getByRole('menuitem', { name: 'Delete artboard' })).toBeVisible();
  await expectEnglishChrome(page);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Properties', exact: true }).click();
  await expectEnglishChrome(page);
  await page.getByRole('button', { name: 'All comments', exact: true }).click();
  await expectEnglishChrome(page);
  await page.getByRole('button', { name: 'All comments', exact: true }).click();
  await page.getByRole('button', { name: 'Leave comment', exact: true }).click();
  const target = board.locator('iframe').contentFrame().getByRole('button', { name: 'Start your workspace', exact: true });
  const bounds = await target.boundingBox();
  if (!bounds) throw new Error('Missing comment target');
  await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await expect(page.getByRole('textbox', { name: 'Comment text' })).toBeVisible();
  await expectEnglishChrome(page);

  await page.goto(design.controlOrigin);
  await chooseLanguage(page, 'Русский');
  await expect(page.getByRole('heading', { name: 'Ваши проекты' })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
});

test('the stand-alone design system uses English for navigation and component examples', async ({ page, design }) => {
  const response = await design.client.request('/api/operations/design_create_design_system', {
    name: 'Style library', slug: 'styles-i18n',
  });
  expect(response.ok).toBe(true);
  await writeFile(join(design.stateDir, 'systems', 'styles-i18n', 'README.md'), '# English overview\n\nTeam documentation.');
  await page.goto(design.controlOrigin);
  await chooseLanguage(page, 'English');
  await page.getByRole('tab', { name: /Design systems/ }).click();
  await page.locator('.ds-catalog-main').filter({ hasText: 'Style library' }).click();
  await expect(page.getByText('Team documentation.')).toBeVisible();
  await expectEnglishChrome(page);
  await page.locator('#ds-nav').getByRole('button', { name: 'Components', exact: true }).click();
  await expect(page.locator('#ds-nav [aria-current]')).toHaveText('Components');
  await expectEnglishChrome(page);
});
