import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { z } from 'zod';
import { listArtboardApprovalsOutputSchema } from '../../src/contracts/artboard-approval.js';
import { test, expect, type DesignScenario } from './fixture.js';
import { connectMcp, mcpOperation } from './mcp-client.js';

const desktopId = 'artboard-landing-desktop';
const mobileId = 'artboard-landing-mobile';
const captureDir = process.env.HELPRA_INLINE_APPROVALS_CAPTURE_DIR;

async function openCanvas(page: Page, design: DesignScenario, artboardId = desktopId) {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${artboardId}`);
  const frame = page.locator(`article[data-artboard-id="${artboardId}"]`);
  await expect(frame).toHaveClass(/\bactive\b/);
  await expect(page.getByLabel('Ключ доступа', { exact: true })).toHaveCount(0);
  await expect(frame.locator('iframe')).toHaveCount(1);
  await expect(frame.locator('.preview-loading')).toHaveCount(0);
  return frame;
}

test('a delayed approval response cannot replace a newer review event', async ({ design, page }) => {
  const frame = await openCanvas(page, design);
  const chip = frame.locator('.artboard-approval-chip');
  const mobileChip = page.locator(`article[data-artboard-id="${mobileId}"] .artboard-approval-chip`);
  const operation = '**/api/operations/design_set_artboard_approval';
  let markSent!: () => void;
  let release!: () => void;
  const sent = new Promise<void>(resolve => { markSent = resolve; });
  const withheld = new Promise<void>(resolve => { release = resolve; });
  await page.route(operation, async route => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    markSent();
    await withheld;
    await route.fulfill({ response });
  });

  try {
    await chip.click();
    await page.getByRole('dialog', { name: 'Статус одобрения макета' }).getByRole('button', { name: 'Одобрено' }).click();
    await sent;
    const next = await design.client.operation('design_set_artboard_approval', {
      workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision,
      artboardIds: [desktopId, mobileId], status: 'needs_rework', note: 'Latest review note',
    }, z.object({ reviewSequence: z.number() }));
    expect(next.reviewSequence).toBe(2);
    await expect(mobileChip).toHaveAttribute('data-approval-status', 'needs_rework');
    const received = page.waitForResponse(response => response.url().endsWith('/design_set_artboard_approval'));
    release();
    await received;
    await expect(chip).toHaveAttribute('data-approval-status', 'needs_rework');
    await expect(chip).toHaveAttribute('data-tooltip', /Latest review note/);
  } finally {
    release();
    await page.unroute(operation);
  }
});

test('artboard header saves all statuses and notes and shares review state', async ({ design, page }) => {
  const frame = await openCanvas(page, design);
  const chip = frame.locator('.artboard-approval-chip');
  const menu = page.getByRole('dialog', { name: 'Статус одобрения макета' });
  const review = page.getByRole('complementary', { name: 'Ревью макетов' });
  const count = page.getByTestId('header-approvals-count');
  const headerReview = page.getByRole('button', { name: 'На одобрение', exact: true });
  const camera = page.locator('.canvas-space');
  const initialCamera = await camera.getAttribute('style');

  await expect(review).toHaveCount(0);
  await expect(chip).toHaveText('Статус');
  const inactive = page.locator(`article[data-artboard-id="${mobileId}"]`);
  const inactiveChip = inactive.locator('.artboard-approval-chip');
  await expect(inactiveChip).toHaveCSS('opacity', '0');
  await inactive.locator('.artboard-paper').hover();
  await expect(inactiveChip).toHaveCSS('opacity', '1');
  await inactive.locator('.frame-title').hover();
  await expect(inactiveChip).toHaveCSS('opacity', '1');
  await page.mouse.move(8, 48);
  await expect(inactiveChip).toHaveCSS('opacity', '0');

  await chip.click();
  await expect(menu.getByRole('button', { name: 'Снять статус' })).toHaveCount(0);
  await menu.getByRole('button', { name: 'Одобрено' }).click();
  await expect(menu).toHaveCount(0);
  await expect(chip).toHaveAttribute('data-approval-status', 'approved');
  await expect(count).toHaveCount(0);
  await expect(camera).toHaveAttribute('style', initialCamera ?? '');
  await expect(frame.locator('.artboard-label .approval-glyph')).toHaveCount(1);

  await chip.click();
  await expect(menu.getByRole('button', { name: 'Одобрено' })).toHaveAttribute('aria-current', 'true');
  await menu.getByRole('button', { name: 'Ожидает одобрения' }).click();
  await expect(count).toHaveText('1');
  await expect(chip).toHaveAttribute('data-approval-status', 'pending_approval');

  await chip.click();
  await menu.getByRole('button', { name: 'На переделку' }).click();
  const note = menu.getByRole('textbox', { name: 'Заметка к статусу' });
  await expect(note).toBeFocused();
  await expect(chip).toHaveAttribute('data-approval-status', 'needs_rework');
  await expect(count).toHaveCount(0);
  await note.fill('Черновик');
  await note.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(chip).toBeFocused();
  await expect(chip).toHaveAttribute('data-approval-status', 'needs_rework');

  const noteText = 'Поправить отступ под заголовком\nВыровнять кнопки';
  await chip.click();
  await menu.getByRole('button', { name: 'Заметка…' }).click();
  await expect(note).toHaveValue('');
  await page.locator('.workspace').click({ position: { x: 10, y: 340 } });
  await expect(menu).toHaveCount(0);
  await chip.click();
  await menu.getByRole('button', { name: 'Ожидает одобрения' }).click();
  await expect(menu).toHaveCount(0);
  await expect(chip).toHaveAttribute('data-approval-status', 'pending_approval');
  await chip.click();
  await menu.getByRole('button', { name: 'На переделку' }).click();
  await note.fill('Поправить отступ под заголовком');
  await note.press('Shift+Enter');
  await note.pressSequentially('Выровнять кнопки');
  await expect(note).toHaveValue(noteText);
  await note.press('Enter');
  await expect(menu).toHaveCount(0);
  await headerReview.click();
  const rework = review.locator('[data-approval-section="needs_rework"]');
  await rework.getByRole('button', { name: 'На переделку · 1', exact: true }).click();
  await expect(rework.locator(`[data-approval-item="${desktopId}"]`)).toContainText(noteText);

  await page.reload();
  await expect(chip).toHaveAttribute('data-approval-status', 'needs_rework');
  const mcp = await connectMcp(design);
  try {
    const { data } = await mcpOperation(mcp, 'design_list_artboard_approvals', {
      workingCopyId: design.workingCopyId,
      status: 'needs_rework',
    }, listArtboardApprovalsOutputSchema);
    expect(data.artboards).toEqual([expect.objectContaining({ artboardId: desktopId, comment: noteText })]);
  } finally {
    await mcp.close();
  }

  await headerReview.click();
  await chip.click();
  await menu.getByRole('button', { name: 'В работе' }).click();
  await expect(menu).toHaveCount(0);
  await expect(chip).toHaveAttribute('data-approval-status', 'in_progress');
  await expect(review.getByRole('button', { name: 'На переделку · 0' })).toBeVisible();
  await chip.click();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(review).toBeVisible();
  await chip.click();
  await menu.getByRole('button', { name: 'Снять статус' }).click();
  await expect(chip).toHaveText('Статус');
  await expect(chip).not.toHaveAttribute('data-approval-status');
});

test('approval popover stays at screen scale and closes during canvas interactions', async ({ design, page }) => {
  const frame = await openCanvas(page, design, mobileId);
  const chip = frame.locator('.artboard-approval-chip');
  const menu = page.getByRole('dialog', { name: 'Статус одобрения макета' });
  const zoomControl = page.getByRole('button', { name: 'Масштаб', exact: true });
  const panTool = page.getByRole('button', { name: 'Перемещение', exact: true });
  await panTool.click();
  const camera = page.locator('.canvas-space');

  for (const zoom of [55, 30, 100, 140]) {
    if (zoom === 100) {
      await zoomControl.click();
      await page.getByRole('button', { name: '100%', exact: true }).click();
    }
    if (zoom === 140) {
      await zoomControl.click();
      const zoomIn = page.getByRole('button', { name: 'Увеличить масштаб', exact: true });
      await zoomIn.click();
      await zoomIn.click();
      await page.keyboard.press('Escape');
    }
    if (zoom === 30) {
      await page.mouse.move(720, 290);
      await page.keyboard.down('Control');
      await page.mouse.wheel(0, 101);
      await page.keyboard.up('Control');
    }
    if (zoom !== 140) await expect(zoomControl).toHaveText(`${zoom}%`);
    const trigger = await chip.boundingBox();
    const viewport = page.viewportSize();
    if (!trigger || !viewport) throw new Error('Missing artboard geometry');
    if (zoom >= 100) {
      // Pan the mobile header against the right edge, and the zoomed menu above its trigger.
      await page.mouse.move(16, 420);
      await page.mouse.wheel(Math.round(trigger.x + trigger.width - viewport.width + 10),
        Math.round(trigger.y - (zoom === 140 ? viewport.height - 100 : 160)));
    }
    await expect(chip).toBeInViewport();
    const before = await camera.getAttribute('style');
    await chip.click();
    await expect(menu).toHaveCSS('font-size', '12px');
    const box = await menu.boundingBox();
    if (!box) throw new Error('Missing approval popover geometry');
    expect(box.width).toBe(236);
    expect(box.x).toBeGreaterThanOrEqual(8);
    expect(box.y).toBeGreaterThanOrEqual(8);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width - 8);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height - 8);
    if (zoom === 140) {
      const movedTrigger = await chip.boundingBox();
      expect(movedTrigger && box.y + box.height < movedTrigger.y).toBe(true);
    }
    expect(await menu.evaluate((element) => element.parentElement === document.body)).toBe(true);
    await expect(camera).toHaveAttribute('style', before ?? '');
    await page.mouse.move(16, 420);
    await page.mouse.wheel(0, 8);
    await expect(menu).toHaveCount(0);
  }

  await chip.click();
  await page.mouse.move(16, 420);
  await page.mouse.down({ button: 'right' });
  await expect(menu).toHaveCount(0);
  await page.mouse.up({ button: 'right' });
});

test('approval menu uses the review surface in both themes', async ({ design, page }) => {
  const frame = await openCanvas(page, design);
  const chip = frame.locator('.artboard-approval-chip');
  const menu = page.getByRole('dialog', { name: 'Статус одобрения макета' });
  await chip.click();
  await menu.getByRole('button', { name: 'Ожидает одобрения' }).click();
  await expect(menu).toHaveCount(0);
  for (const [theme, surface] of [['dark', 'rgb(58, 58, 58)'], ['light', 'rgb(252, 251, 249)']] as const) {
    await page.evaluate((nextTheme) => {
      document.documentElement.dataset.theme = nextTheme;
    }, theme);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(frame.frameLocator('iframe').locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(frame.locator('.artboard-label').getByRole('button', {
      name: /Светлая тема|Тёмная тема|Показать парную тему рядом/,
    })).toHaveCount(0);
    await chip.click();
    await expect(menu).toHaveCSS('background-color', surface);
    await expect(menu).toHaveCSS('border-radius', '12px');
    await expect(menu.getByRole('button', { name: 'Ожидает одобрения' })).toHaveAttribute('aria-current', 'true');
    if (captureDir) {
      await mkdir(captureDir, { recursive: true });
      await page.screenshot({ path: join(captureDir, `inline-status-${theme}.png`), animations: 'disabled' });
    }
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
  }
});

test('optimistic approval updates immediately, keeps iframes mounted with zero topology refetch, handles rapid clicks and error rollback', async ({ design, page }) => {
  const frame = await openCanvas(page, design);
  const chip = frame.locator('.artboard-approval-chip');
  const menu = page.getByRole('dialog', { name: 'Статус одобрения макета' });

  // Wait for both artboards on the page to have live iframes mounted
  const mobileFrame = page.locator(`article[data-artboard-id="${mobileId}"]`);
  await expect(mobileFrame.locator('iframe')).toHaveCount(1);
  const initialDesktopSrc = await frame.locator('iframe').getAttribute('src');
  const initialMobileSrc = await mobileFrame.locator('iframe').getAttribute('src');

  // Track network calls after canvas is settled
  const calls: string[] = [];
  page.on('request', (req) => {
    const pathname = new URL(req.url()).pathname;
    if (pathname.startsWith('/api/operations/')) calls.push(pathname.slice('/api/operations/'.length));
  });

  // Artificially delay the approval endpoint to verify 0ms optimistic UI
  let failNext = false;
  const hold: { release?: () => void } = {};
  let holdNext = true;
  await page.route('**/api/operations/design_set_artboard_approval', async (route) => {
    if (failNext) {
      failNext = false;
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, error: { code: 'service_unavailable', message: 'Simulated approval error' } }),
      });
      return;
    }
    if (holdNext) {
      holdNext = false;
      await new Promise<void>((resolve) => { hold.release = resolve; });
    }
    await route.continue();
  });

  // Click approve while server request is held -> chip updates immediately (optimistic UI)
  await chip.click();
  await menu.getByRole('button', { name: 'Одобрено' }).click();
  await expect(menu).toHaveCount(0);
  await expect(chip).toHaveAttribute('data-approval-status', 'approved');

  // Rapid consecutive click on the second artboard while the first request is STILL in flight
  await mobileFrame.locator('.artboard-paper').hover();
  const mobileChip = mobileFrame.locator('.artboard-approval-chip');
  await mobileChip.click();
  await menu.getByRole('button', { name: 'Ожидает одобрения' }).click();
  await expect(mobileChip).toHaveAttribute('data-approval-status', 'pending_approval');
  await expect(page.getByTestId('header-approvals-count')).toHaveText('1');

  // Release the held first request; both queued mutations complete in order with zero conflicts
  await expect.poll(() => Boolean(hold.release)).toBe(true);
  hold.release?.();
  await expect.poll(() => calls.filter((c) => c === 'design_set_artboard_approval').length).toBe(2);

  // Give SSE debounce window time to settle, then verify ZERO topology reload and ZERO render rebuild
  await page.waitForTimeout(350);
  expect(calls.filter((c) => c === 'design_get_context')).toEqual([]);
  expect(calls.filter((c) => c === 'design_render')).toEqual([]);
  expect(await frame.locator('iframe').getAttribute('src')).toBe(initialDesktopSrc);
  expect(await mobileFrame.locator('iframe').getAttribute('src')).toBe(initialMobileSrc);

  // Error rollback: simulated failure reverts optimistic status cleanly
  failNext = true;
  await chip.click();
  await menu.getByRole('button', { name: 'В работе' }).click();
  await expect(chip).toHaveAttribute('data-approval-status', 'approved');

  // Reload confirms both rapid mutations persisted on disk
  await page.unroute('**/api/operations/design_set_artboard_approval');
  await page.reload();
  await expect(frame.locator('.artboard-approval-chip')).toHaveAttribute('data-approval-status', 'approved');
  await expect(mobileFrame.locator('.artboard-approval-chip')).toHaveAttribute('data-approval-status', 'pending_approval');
});

test('inline header chip auto-advances to next pending_approval on approve, stays on last pending, and stays on needs_rework', async ({
  design,
  page,
}) => {
  const postApproval = async (artboardId: string, status: string) => {
    const res = await fetch(
      `${design.controlOrigin}/api/working-copies/${design.workingCopyId}/artboards/${artboardId}/approval`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${design.agentToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ status }),
      },
    );
    expect(res.status).toBe(200);
  };

  // Pending queue (updatedAt desc): artboard-landing-desktop -> artboard-app-desktop
  await postApproval('artboard-app-desktop', 'pending_approval');
  await page.waitForTimeout(15);
  await postApproval(desktopId, 'pending_approval');

  const frame = await openCanvas(page, design, desktopId);
  const menu = page.getByRole('dialog', { name: 'Статус одобрения макета' });
  const count = page.getByTestId('header-approvals-count');
  await expect(count).toHaveText('2');

  // Approving via inline chip auto-advances across canvases to artboard-app-desktop
  await frame.locator('.artboard-approval-chip').click();
  await menu.getByRole('button', { name: 'Одобрено' }).click();
  await expect(menu).toHaveCount(0);
  await expect(count).toHaveText('1');
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', 'artboard-app-desktop');
  await expect(page.locator('.workspace')).toHaveAttribute('data-canvas-id', 'canvas-app');

  // Needs rework from inline chip does NOT fly away even when another artboard is pending
  await postApproval(mobileId, 'pending_approval');
  await expect(count).toHaveText('2');
  const appFrame = page.locator('article[data-artboard-id="artboard-app-desktop"]');
  await appFrame.locator('.artboard-approval-chip').click();
  await menu.getByRole('button', { name: 'На переделку' }).click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', 'artboard-app-desktop');
  await expect(menu.getByRole('textbox', { name: 'Заметка к статусу' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);

  // Switch to the last remaining pending_approval artboard and approve via chip -> stays in place with no camera jump
  await page.getByRole('button', { name: 'На одобрение', exact: true }).click();
  await page.locator(`[data-approval-item="${mobileId}"]`).click();
  await page.getByRole('button', { name: 'Закрыть панель ревью', exact: true }).click();
  const lastFrame = page.locator(`article[data-artboard-id="${mobileId}"]`);
  await expect(lastFrame).toHaveClass(/\bactive\b/);
  await page.waitForTimeout(400);
  const cameraBeforeLast = await page.locator('.canvas-space').getAttribute('style');
  await lastFrame.locator('.artboard-approval-chip').click();
  await menu.getByRole('button', { name: 'Одобрено' }).click();
  await expect(menu).toHaveCount(0);
  await expect(count).toHaveCount(0);
  await expect(lastFrame).toHaveClass(/\bactive\b/);
  await expect(lastFrame.locator('.artboard-approval-chip')).toHaveAttribute('data-approval-status', 'approved');
  await page.waitForTimeout(250);
  await expect(page.locator('.canvas-space')).toHaveAttribute('style', cameraBeforeLast ?? '');
});

test('Delete in an approval dialog leaves the selected frame intact', async ({ page, design }) => {
  const frame = await openCanvas(page, design);
  await frame.locator('.artboard-approval-chip').click();
  const menu = page.getByRole('dialog', { name: 'Статус одобрения макета' });
  await menu.getByRole('button', { name: 'Одобрено' }).focus();
  await page.keyboard.press('Delete');
  await expect(menu).toBeVisible();
  await expect(frame).toHaveClass(/\bactive\b/);
  const approvals = await design.client.operation('design_list_artboard_approvals', { workingCopyId: design.workingCopyId }, listArtboardApprovalsOutputSchema);
  expect(approvals.artboards.some(board => board.artboardId === desktopId)).toBe(true);
});
