import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page, TestInfo } from '@playwright/test';
import { z } from 'zod';
import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';
import { signIn } from '../fixtures/external-account-browser.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { board, openGroupMenu, selectPage, setCanvasPreferences } from '../ui/canvas-multiselect-browser.js';
import { canvasUrl, desktopBoard, openComment, saveCommentLocally } from './agent-delivery-steps.js';
import { installHost } from './comment-pool-host.js';
import { expect, test, type DesignScenario } from './fixture.js';

const mobileBoard = 'artboard-landing-mobile';
const captureDir = process.env.HELPRA_MENU_CAPTURE_DIR;
const colors = {
  dark: { surface: 'rgb(36, 36, 36)', hover: 'rgb(65, 60, 57)', selected: 'rgb(72, 55, 47)' },
  light: { surface: 'rgb(255, 255, 255)', hover: 'rgb(244, 236, 229)', selected: 'rgb(242, 223, 211)' },
} as const;
type Theme = keyof typeof colors;

async function seedApproval(design: DesignScenario, artboardIds: string[]) {
  await design.client.operation('design_set_artboard_approval', {
    workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision,
    artboardIds, status: 'approved',
  }, z.object({ reviewSequence: z.number() }));
}

async function openCanvas(page: Page, design: DesignScenario, theme: Theme) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(canvasUrl(design));
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await expect(board(page, desktopBoard).frameLocator('iframe').getByRole('button', { name: 'Start your workspace' })).toBeVisible();
}

async function expectSurface(menu: Locator, theme: Theme) {
  await expect(menu).toHaveCSS('background-color', colors[theme].surface);
  await expectCompactPopup(menu, theme, 'lift');
}

async function expectSelected(menu: Locator, check: string, theme: Theme) {
  const selected = menu.getByRole('menuitemradio', { checked: true });
  await expect(selected).toHaveCount(1);
  await expect(selected).toHaveCSS('background-color', colors[theme].selected);
  await expect(selected.locator(check)).toBeVisible();
}

async function capture(page: Page, name: string, theme: Theme, info: TestInfo) {
  const file = `${name}-${theme}.png`;
  if (captureDir) await mkdir(captureDir, { recursive: true });
  await page.screenshot({ path: captureDir ? join(captureDir, file) : info.outputPath(file), animations: 'disabled' });
}

async function expectContextMenuNavigation(menu: Locator) {
  const active = menu.locator('button.active');
  const hoveredId = await active.getAttribute('id');
  if (!hoveredId) throw new Error('The hovered menu item is missing its id');
  await menu.press('ArrowDown');
  await expect(active).not.toHaveAttribute('id', hoveredId);
  await menu.press('ArrowUp');
  await expect(active).toHaveAttribute('id', hoveredId);
  await menu.press('Escape');
  await expect(menu).toBeHidden();
}

async function expectActionMenuNavigation(menu: Locator, trigger: Locator) {
  const items = menu.locator('button:enabled');
  const count = await items.count();
  expect(count).toBeGreaterThan(1);
  const selectedIndex = await items.evaluateAll(buttons => buttons.findIndex(button => button.getAttribute('aria-checked') === 'true'));
  const initialIndex = Math.max(0, selectedIndex);
  const nextIndex = (initialIndex + 1) % count;
  await expect(items.nth(initialIndex)).toBeFocused();
  await menu.page().keyboard.press('ArrowDown');
  await expect(items.nth(nextIndex)).toBeFocused();
  await menu.page().keyboard.press('ArrowUp');
  await expect(items.nth(initialIndex)).toBeFocused();
  await menu.page().keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(trigger).toBeFocused();
}

for (const theme of ['dark', 'light'] as const) {
  test.describe(`${theme} menu surfaces`, () => {
    test('artboard and group right-click menus show distinct status and hover rows', async ({ design, page }, info) => {
      await seedApproval(design, [desktopBoard, mobileBoard]);
      await setCanvasPreferences(page, theme, 'ru');
      await openCanvas(page, design, theme);
      await board(page, desktopBoard).locator('.frame-title').click({ button: 'right' });
      const artboardMenu = page.locator('.design-context-menu');
      await expectSurface(artboardMenu, theme);
      await expectSelected(artboardMenu, '.helpra-context-item-check svg', theme);
      const preview = artboardMenu.getByRole('menuitem', { name: 'Просмотр макета', exact: true });
      await preview.hover();
      await expect(preview).toHaveCSS('background-color', colors[theme].hover);
      await capture(page, 'artboard-context-menu', theme, info);
      await expectContextMenuNavigation(artboardMenu);

      await selectPage(page, 2);
      const groupMenu = await openGroupMenu(page, board(page, desktopBoard));
      await expectSurface(groupMenu, theme);
      await expectSelected(groupMenu, '.helpra-context-item-check svg', theme);
      const groupStatus = groupMenu.getByRole('menuitemradio', { name: 'На доработке', exact: true });
      await groupStatus.hover();
      await expect(groupStatus).toHaveCSS('background-color', colors[theme].hover);
      await capture(page, 'group-context-menu', theme, info);
      await expectContextMenuNavigation(groupMenu);
    });

    test('page actions use the same surface and support arrows and Escape', async ({ design, page }, info) => {
      await setCanvasPreferences(page, theme, 'ru');
      await openCanvas(page, design, theme);
      await page.getByTestId('canvas-breadcrumb').locator('.canvas-breadcrumb-trigger').click();
      const nav = page.getByTestId('canvas-nav-panel');
      await nav.locator('.canvas-nav-page-row').first().getByRole('button').first().click({ button: 'right' });
      const menu = page.locator('.design-context-menu.context-menu-page-actions');
      await expectSurface(menu, theme);
      const action = menu.getByRole('menuitem', { name: 'Переименовать', exact: true });
      await action.hover();
      await expect(action).toHaveCSS('background-color', colors[theme].hover);
      await capture(page, 'page-context-menu', theme, info);
      await expectContextMenuNavigation(menu);
      await expect(nav).toBeVisible();
    });

    test('comment and reply delivery menus show the current mode and support arrows and Escape', async ({ design, page }, info) => {
      await installHost(page, theme, 'ru', async () => ({ delivered: true }));
      await openCanvas(page, design, theme);
      const draft = await openComment(page);
      await draft.getByRole('textbox').fill('Проверка комментария');
      await checkDeliveryMenu(draft, 'comment-delivery-menu');
      await saveCommentLocally(page, draft);

      const thread = page.locator('.canvas-thread-popup');
      await thread.getByRole('textbox').fill('Проверка ответа');
      await checkDeliveryMenu(thread.locator('footer'), 'reply-delivery-menu');

      async function checkDeliveryMenu(form: Locator, name: string) {
        const trigger = form.getByRole('button', { name: 'Способ отправки', exact: true });
        await trigger.press('ArrowDown');
        const menu = page.locator('.context-menu-comment-delivery');
        await expectSurface(menu, theme);
        await expectSelected(menu, 'svg.helpra-action-menu__check', theme);
        const hover = menu.locator('button[aria-checked="false"]:enabled').last();
        await hover.hover();
        await expect(hover).toHaveCSS('background-color', colors[theme].hover);
        await capture(page, name, theme, info);
        await expectActionMenuNavigation(menu, trigger);
      }
    });

    test('approval queue actions show the current workflow status and support arrows and Escape', async ({}, info) => {
      const fixture = await externalEditorFixture({ tls: true });
      try {
        const browser = await fixture.launchBrowser();
        try {
          const page = await browser.newPage({ colorScheme: theme, viewport: { width: 1440, height: 1000 } });
          const { workingCopyId } = fixture.a;
          const { headers } = await fixture.session('admin');
          const review = await fixture.success('design_get_artboard_workflow', { workingCopyId }, headers);
          await fixture.success('design_set_artboard_workflow', {
            workingCopyId, artboardIds: [desktopBoard], statusId: 'pending_approval',
            expectedRevision: review.contentRevision, expectedReviewRevision: review.reviewRevision,
            expectedWorkflowVersion: review.workflowVersion, operationId: 'pending-menu-status',
          }, headers);
          await page.emulateMedia({ reducedMotion: 'reduce' });
          await signIn(page, fixture.controlOrigin, admin.email, admin.password);
          await page.goto(`${fixture.controlOrigin}/?${new URLSearchParams({ workingCopyId, artboardId: desktopBoard })}`);
          await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
          await expect(board(page, desktopBoard).frameLocator('iframe').getByRole('button', { name: 'Start your workspace' })).toBeVisible();
          await page.getByRole('button', { name: 'Review', exact: true }).click();
          const panel = page.locator('.approvals-panel');
          await panel.locator(`[data-approval-item="${desktopBoard}"] .approval-row-main`).click();
          const trigger = panel.getByRole('button', { name: 'More actions', exact: true });
          await trigger.press('ArrowDown');
          const menu = page.locator('.approvals-menu');
          await expectSurface(menu, theme);
          await expectSelected(menu, 'svg.helpra-action-menu__check', theme);
          const hover = menu.getByRole('menuitem', { name: 'Clear status', exact: true });
          await hover.hover();
          await expect(hover).toHaveCSS('background-color', colors[theme].hover);
          await capture(page, 'approval-queue-menu', theme, info);
          await expectActionMenuNavigation(menu, trigger);
        } finally {
          await browser.close();
        }
      } finally {
        await fixture.close();
      }
    });
  });
}
