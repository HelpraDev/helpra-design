import type { Page } from '@playwright/test';
import { z } from 'zod';
import { listArtboardApprovalsOutputSchema } from '../../src/contracts/artboard-approval.js';
import { reviewImageSchema } from '../../src/contracts/review-image.js';
import { test, expect } from './fixture.js';
import { connectMcp, mcpOperation } from './mcp-client.js';
import { expectPopupExit, pauseNextPopupEntrance } from '../fixtures/popup-exit-motion.js';

import { desktopId, mobileId, openCanvas } from './inline-approval-steps.js';
import { png, savedRevision } from './revision-steps.js';

for (const content of ['text', 'photo'] as const) {
  test(`clears the last saved ${content} while keeping the inline rework status`, async ({ design, page }) => {
    const existing = content === 'text' ? { note: 'Already saved revision' } : {
      attachmentIds: [(await design.client.operation('design_upload_review_attachment', {
        workingCopyId: design.workingCopyId, fileName: 'saved.png', mimeType: 'image/png', base64: png.toString('base64'),
      }, reviewImageSchema)).id],
    };
    await design.client.operation('design_set_artboard_approval', {
      workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision, artboardId: desktopId,
      status: 'needs_rework', ...existing,
    }, z.object({ reviewSequence: z.number() }));
    const frame = await openCanvas(page, design);
    const chip = frame.locator('.artboard-approval-chip');
    const panel = page.getByRole('dialog', { name: 'Статус одобрения макета' });
    const note = panel.getByRole('textbox', { name: 'Что поправить?' });
    const photo = panel.getByRole('button', { name: 'Удалить вложение saved.png' });
    const save = panel.getByRole('button', { name: 'Сохранить', exact: true });
    async function openRework() {
      await chip.click();
      await panel.getByRole('button', { name: 'На переделку', exact: true }).click();
      await expect(note).toBeEditable();
    }
    await openRework();
    if (content === 'text') {
      await expect(note).toHaveValue('Already saved revision');
      await note.fill('');
    } else {
      await expect(note).toHaveValue('');
      await photo.click();
    }
    await expect(save).toBeEnabled();
    await note.press('Enter');
    await expect(panel).toBeHidden();
    const saved = await savedRevision(design);
    expect(saved?.status).toBe('needs_rework');
    expect(saved?.note ?? '').toBe('');
    expect(saved?.attachmentIds ?? []).toEqual([]);
    await page.reload();
    await openRework();
    await expect(note).toHaveValue('');
    await expect(photo).toHaveCount(0);
    await expect(save).toBeDisabled();
  });
}

async function fitCanvas(page: Page) {
  await page.getByRole('button', { name: 'Масштаб', exact: true }).click();
  await page.getByRole('button', { name: 'По экрану', exact: true }).click();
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
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const frame = await openCanvas(page, design);
  const chip = frame.locator('.artboard-approval-chip');
  const menu = page.getByRole('dialog', { name: 'Статус одобрения макета' });
  const review = page.getByRole('complementary', { name: 'Ревью макетов' });
  const count = page.getByTestId('header-approvals-count');
  const headerReview = page.getByRole('button', { name: 'На одобрение', exact: true });
  const camera = page.locator('.canvas-space');
  await fitCanvas(page);
  const initialCamera = await camera.getAttribute('style');

  await expect(review).toHaveCount(0);
  await expect(chip).toHaveText('Статус');
  const inactive = page.locator(`article[data-artboard-id="${mobileId}"]`);
  const inactiveChip = inactive.locator('.artboard-approval-chip');
  await page.mouse.move(8, 48);
  await expect(inactiveChip).toHaveCSS('opacity', '0');
  const preview = inactive.locator('.artboard-paper iframe');
  await expect(preview).toBeInViewport();
  await preview.hover();
  await expect(inactiveChip).toHaveCSS('opacity', '1');
  await page.mouse.move(8, 48);
  await expect(inactiveChip).toHaveCSS('opacity', '0');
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
  const note = menu.getByRole('textbox', { name: 'Что поправить?' });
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

  for (const zoom of [45, 25, 100, 140]) {
    if (zoom !== 140) {
      await zoomControl.click();
      await page.locator('.zoom-presets').getByRole('button', { name: String(zoom) + '%', exact: true }).click();
    }
    if (zoom === 140) {
      await zoomControl.click();
      const zoomIn = page.getByRole('button', { name: 'Увеличить масштаб', exact: true });
      await zoomIn.click();
      await zoomIn.click();
      await page.keyboard.press('Escape');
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
    await expect.poll(async () => (await menu.boundingBox())?.width).toBe(280);
    const box = await menu.boundingBox();
    if (!box) throw new Error('Missing approval popover geometry');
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

for (const [theme, language, at] of [['dark', 'ru', 25], ['light', 'en', 45]] as const) {
  test(`Escape preserves the animated artboard status menu in ${theme} ${language}`, async ({ design, page }) => {
    await page.addInitScript(({ theme, language }) => {
      localStorage.setItem('helpra-design-ui-theme', theme);
      localStorage.setItem('helpra.ui.language', language);
    }, { theme, language });
    await design.client.operation('design_set_artboard_approval', {
      workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision,
      artboardIds: [desktopId], status: 'pending_approval',
    }, z.object({ reviewSequence: z.number() }));
    const frame = await openCanvas(page, design);
    const chip = frame.locator('.artboard-approval-chip');
    await expect(chip).toHaveAttribute('data-approval-status', 'pending_approval');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await chip.click();
    await page.keyboard.press('Escape');
    await expect(page.locator('.inline-approval-popover')).toHaveCount(0);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const menu = page.locator('.design-context-menu:not([data-overlay-exit])');
    await pauseNextPopupEntrance(page, '.design-context-menu');
    const [proof] = await Promise.all([
      expectPopupExit(menu, '.design-context-menu', { at }),
      frame.locator('.frame-title').click({ button: 'right' }),
    ]);
    const tint = theme === 'dark' ? 'rgb(72, 55, 47)' : 'rgb(242, 223, 211)';
    expect(proof.selectedBackground).toBe(tint);
    expect(proof.exitBackground).toBe(tint);
  });
}

test('a detached in-flight popup recovers its visible frame from the entrance timing', async ({ design, page }) => {
  await openCanvas(page, design);
  await pauseNextPopupEntrance(page, '.detached-popup-fixture');
  await page.evaluate(() => {
    const popup = document.createElement('div');
    popup.className = 'helpra-context-menu detached-popup-fixture';
    popup.style.cssText = 'position:fixed; inset: 150px auto auto 240px; margin:0; width:180px; padding:12px';
    popup.textContent = 'Detached popup';
    popup.popover = 'manual';
    document.body.append(popup);
    popup.showPopover();
  });
  await expectPopupExit(page.locator('.detached-popup-fixture:not([data-overlay-exit])'), '.detached-popup-fixture', { at: 35, detach: true });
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
  await fitCanvas(page);
  await mobileFrame.locator('.frame-title').hover();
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
  await expect(menu.getByRole('textbox', { name: 'Что поправить?' })).toBeFocused();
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
