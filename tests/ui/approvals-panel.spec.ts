import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test as base, expect } from '../e2e/fixture.js';
import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';

const captureDir = process.env.HELPRA_APPROVALS_CAPTURE_DIR;

const test = base.extend<{ checkBrowserErrors: void }>({
  checkBrowserErrors: [async ({ page, design }, use) => {
    const errors: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    page.on('pageerror', (error) => errors.push(error.message));
    await use();
    expect(errors, `Browser errors with the test service at ${design.controlOrigin}`).toEqual([]);
  }, { auto: true }],
});

test.use({ actionTimeout: 15_000, deviceScaleFactor: 2 });

test('review groups, queue, one-click actions and notes across themes and reload', async ({
  design,
  page,
}) => {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}`);
  await expect(page.locator('article.artboard.active')).toBeVisible();
  await expect(page.getByLabel('Ключ доступа', { exact: true })).toHaveCount(0);

  // Initially no pending approvals → header button visible without counter pill
  const headerTrigger = page.getByRole('button', { name: 'На одобрение', exact: true });
  await expect(headerTrigger).toBeVisible();
  await expect(page.getByTestId('header-approvals-count')).toHaveCount(0);
  await expect(headerTrigger.locator('.approval-glyph')).toHaveCount(0);

  // Set all 4 statuses via HTTP API (2 pending, 2 in_progress [1 explicit + 1 default], 1 rework, 4 approved)
  const postApproval = async (artboardId: string, body: Record<string, unknown>, token = design.agentToken) => {
    const res = await fetch(
      `${design.controlOrigin}/api/working-copies/${design.workingCopyId}/artboards/${artboardId}/approval`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      },
    );
    expect(res.status).toBe(200);
  };

  await postApproval('artboard-landing-desktop', {
    status: 'pending_approval',
    note: 'Обновлён hero-блок и отступы кнопок',
  });
  await postApproval('artboard-app-desktop', {
    status: 'pending_approval',
    note: 'Готово к ревью: обновлена правая панель задач',
  });
  await postApproval('artboard-app-mobile', {
    status: 'in_progress',
    note: 'Доработка мобильного заголовка · шаг 2 из 3',
  });
  await postApproval('artboard-admin-desktop', {
    status: 'needs_rework',
    note: 'Уточнить контраст вторичных подписей',
  }, design.token);
  // Batch-approve 4 screens so in_progress holds 2 clean rows (1 explicit + 1 default) and all 4 sections fit cleanly on screen
  const batchApproveRes = await fetch(
    `${design.controlOrigin}/api/working-copies/${design.workingCopyId}/approvals`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${design.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        artboardIds: [
          'artboard-landing-mobile',
          'artboard-app-empty',
          'artboard-app-loading',
          'artboard-app-error',
        ],
        status: 'approved',
        note: 'Согласовано для релиза',
      }),
    },
  );
  expect(batchApproveRes.status).toBe(200);

  // Live SSE refresh updates the queue indicator.
  await expect(page.getByTestId('header-approvals-count')).toHaveText('2');
  await expect(headerTrigger.locator('.approval-glyph--pending_approval')).toBeVisible();

  // Subtle status badge appears on artboards with status
  await expect(
    page.locator('article[data-artboard-id="artboard-landing-desktop"] [data-approval-status="pending_approval"]'),
  ).toBeVisible();

  // Open the floating right approvals panel
  await headerTrigger.click();
  const panel = page.getByRole('complementary', { name: 'Ревью макетов' });
  await expect(panel).toBeVisible();
  await expect(panel).toHaveCSS('width', '312px');
  await expect(panel.getByRole('tablist')).toHaveCount(0);
  await expect(panel.getByRole('textbox')).toHaveCount(0);

  // Verify strict top-to-bottom order of all 4 sections + counters
  const sectionOrder = await panel.locator('[data-approval-section]').evaluateAll(
    (elements) => elements.map((el) => el.getAttribute('data-approval-section')),
  );
  expect(sectionOrder).toEqual(['pending_approval', 'in_progress', 'needs_rework', 'approved']);

  const pendingToggle = panel.locator('[data-approval-section="pending_approval"] .approvals-section-toggle');
  const inProgressToggle = panel.locator('[data-approval-section="in_progress"] .approvals-section-toggle');
  const reworkToggle = panel.locator('[data-approval-section="needs_rework"] .approvals-section-toggle');
  const approvedToggle = panel.locator('[data-approval-section="approved"] .approvals-section-toggle');

  await expect(pendingToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(pendingToggle).toContainText('Ожидают одобрения · 2');
  await expect(inProgressToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(inProgressToggle).toContainText('В работе · 2');
  await expect(reworkToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(reworkToggle).toContainText('На переделку · 1');
  await expect(approvedToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(approvedToggle).toContainText('Одобрено · 4');

  const changeTheme = async (theme: 'dark' | 'light') => {
    await page.evaluate((nextTheme) => {
      document.documentElement.dataset.theme = nextTheme;
    }, theme);
    await page.mouse.move(5, 52);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  };
  const capture = async (theme: 'dark' | 'light') => {
    if (!captureDir) return;
    await mkdir(captureDir, { recursive: true });
    await expect(page.locator('article.artboard.active iframe')).toHaveCount(1, { timeout: 30_000 });
    await expect(page.locator('.preview-loading')).toHaveCount(0, { timeout: 30_000 });
    await page.screenshot({ path: join(captureDir, `approvals-panel-${theme}.png`), scale: 'css' });
    await panel.screenshot({ path: join(captureDir, `approvals-panel-crop-${theme}.png`) });
  };

  for (const theme of ['dark', 'light'] as const) {
    await changeTheme(theme);
    const activeRow = panel.locator('[aria-current="true"]');
    await expectCompactPopup(panel, theme, 'lift');
    await expect(activeRow).toHaveCSS('border-top-width', '0px');
    await expect(activeRow).not.toHaveCSS('box-shadow', 'none');
    for (const button of ['.approvals-approve-btn', '.approvals-rework-btn']) {
      await expect(panel.locator(button)).toHaveCSS('border-top-width', '0px');
      await expect(panel.locator(button)).not.toHaveCSS('box-shadow', 'none');
    }
    await expect(activeRow.locator('.approval-row-sub')).toHaveCSS('text-overflow', 'ellipsis');
    await expect(activeRow.locator('.approval-row-sub')).toHaveAttribute('data-tooltip', 'Overview · Обновлён hero-блок и отступы кнопок');
    await expect.poll(() => panel.evaluate(element => {
      const selected = element.querySelector('.approval-row[aria-current="true"] .approval-row-title');
      const other = element.querySelector('.approval-row:not([aria-current]) .approval-row-title');
      if (!selected || !other) return false;
      const colorsMatch = getComputedStyle(selected).color === getComputedStyle(other).color;
      const transitioning = [selected, other].some(title => title.getAnimations().some(animation =>
        animation instanceof CSSTransition && animation.transitionProperty === 'color' && animation.playState === 'running'));
      return colorsMatch && !transitioning;
    })).toBe(true);
    await capture(theme);
  }
  await changeTheme('dark');

  const reworkSection = panel.locator('[data-approval-section="needs_rework"]');
  await reworkToggle.click();
  await expect(reworkSection.getByRole('button', { name: /admin desktop/ }).locator('.approval-glyph--needs_rework')).toBeVisible();
  await reworkToggle.click();
  await expect(reworkSection.getByRole('list')).toHaveCount(0);

  // Click an artboard on ANOTHER canvas/page (Client app / Inbox -> artboard-app-desktop)
  await panel.locator('[data-approval-item="artboard-app-desktop"]').click();
  await expect(page.locator('.workspace')).toHaveAttribute('data-canvas-id', 'canvas-app');
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', 'artboard-app-desktop');

  // Verify camera smoothly centers the target artboard inside the visible area clear of the open right panel
  await expect.poll(async () => {
    return page.evaluate(() => {
      const workspace = document.querySelector('.workspace');
      const artboard = document.querySelector('article.artboard.active .artboard-paper');
      const drawer = document.querySelector('.approvals-panel');
      if (!workspace || !artboard || !drawer) return null;
      const ws = workspace.getBoundingClientRect();
      const ab = artboard.getBoundingClientRect();
      const dr = drawer.getBoundingClientRect();
      const visibleLeft = ws.left + 40;
      const visibleRight = dr.left - 12;
      const visibleCenterX = (visibleLeft + visibleRight) / 2;
      const abCenterX = (ab.left + ab.right) / 2;
      return {
        centered: Math.abs(abCenterX - visibleCenterX) < 8,
        clearsDrawer: ab.right <= dr.left + 1,
        insideLeft: ab.left >= ws.left,
      };
    });
  }, { timeout: 10_000 }).toEqual({
    centered: true,
    clearsDrawer: true,
    insideLeft: true,
  });

  const next = panel.getByRole('button', { name: 'Следующий на одобрение', exact: true });
  const previous = panel.getByRole('button', { name: 'Предыдущий на одобрение', exact: true });
  await expect(page.getByTestId('approvals-queue-position')).toHaveText('1 / 2');
  await next.click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', 'artboard-landing-desktop');
  await expect(page.locator('.workspace')).toHaveAttribute('data-canvas-id', 'canvas-landing');
  await expect(page.getByTestId('approvals-queue-position')).toHaveText('2 / 2');

  await page.keyboard.press('[');
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', 'artboard-app-desktop');
  await expect(page.getByTestId('approvals-queue-position')).toHaveText('1 / 2');
  await page.keyboard.press(']');
  await expect(page.getByTestId('approvals-queue-position')).toHaveText('2 / 2');
  await previous.click();
  await expect(page.getByTestId('approvals-queue-position')).toHaveText('1 / 2');

  // 1-click "Одобрить" on artboard-app-desktop auto-advances to the next pending artboard (artboard-landing-desktop)
  await panel.getByRole('button', { name: 'Одобрить', exact: true }).click();
  await expect(pendingToggle).toContainText('Ожидают одобрения · 1');
  await expect(approvedToggle).toContainText('Одобрено · 5');
  await expect(page.getByTestId('header-approvals-count')).toHaveText('1');
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', 'artboard-landing-desktop');
  await expect(page.locator('.workspace')).toHaveAttribute('data-canvas-id', 'canvas-landing');
  await expect(page.getByTestId('approvals-queue-position')).toHaveText('1 / 1');

  // Re-open the just-approved artboard-app-desktop to verify its "Одобрено" state and overflow actions
  await approvedToggle.click();
  await panel.locator('[data-approval-item="artboard-app-desktop"]').click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', 'artboard-app-desktop');
  await expect(panel.getByTestId('approvals-active-actions')).toContainText('Одобрено');
  await approvedToggle.click();

  const more = panel.getByRole('button', { name: 'Другие действия', exact: true });
  const actions = page.getByRole('menu', { name: 'Другие действия', exact: true });
  await more.click();
  await expect(actions.getByRole('menuitem', { name: 'На одобрение', exact: true })).toBeVisible();
  await expect(actions.getByRole('menuitem', { name: 'Снять статус', exact: true })).toBeVisible();
  await expect.poll(() => more.evaluate(trigger => new Promise(resolve => requestAnimationFrame(() => {
    const menu = document.getElementById(trigger.getAttribute('aria-controls') ?? '');
    if (!menu) return resolve(null);
    const menuBox = menu.getBoundingClientRect();
    const triggerBox = trigger.getBoundingClientRect();
    resolve({
      clearsTrigger: menuBox.bottom < triggerBox.top,
      alignedRight: Math.abs(menuBox.right - triggerBox.right) <= 1,
    });
  })))).toEqual({ clearsTrigger: true, alignedRight: true });
  await page.keyboard.press('Escape');
  await expect(actions).toBeHidden();
  await expect(panel).toBeVisible();
  await more.click();
  await actions.getByRole('menuitem', { name: 'В работу', exact: true }).click();
  await expect(inProgressToggle).toContainText('В работе · 3');
  await expect(approvedToggle).toContainText('Одобрено · 4');

  // Clicking "На переделку" opens & focuses the note input without committing prematurely; Escape cancels cleanly.
  await next.click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', 'artboard-landing-desktop');
  await panel.getByRole('button', { name: 'На переделку', exact: true }).click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', 'artboard-landing-desktop');
  await expect(pendingToggle).toContainText('Ожидают одобрения · 1');
  await expect(reworkToggle).toContainText('На переделку · 1');
  const note = panel.getByRole('textbox', { name: 'Что изменить?' });
  await expect(note).toBeFocused();
  await note.press('[');
  await expect(note).toHaveValue('[');
  await note.press('Escape');
  await expect(note).toHaveCount(0);
  await expect(panel).toBeVisible();
  await expect(pendingToggle).toContainText('Ожидают одобрения · 1');

  await panel.getByRole('button', { name: 'На переделку', exact: true }).click();
  await expect(note).toHaveValue('');
  await expect(panel.locator('button[type=submit]')).toBeDisabled();
  await note.fill('   ');
  await expect(panel.locator('button[type=submit]')).toBeDisabled();
  await note.fill('Сдвинуть кнопку правее');
  await expect(panel.locator('button[type=submit]')).toBeEnabled();
  await note.press('Enter');
  await expect(note).toHaveCount(0);
  await expect(pendingToggle).toContainText('Ожидают одобрения · 0');
  await expect(reworkToggle).toContainText('На переделку · 2');
  await expect(page.getByTestId('header-approvals-count')).toHaveCount(0);
  await expect(next).toBeDisabled();
  await expect(previous).toBeDisabled();
  await reworkToggle.click();
  await expect(reworkSection).toContainText('Сдвинуть кнопку правее');

  await more.click();
  await actions.getByRole('menuitem', { name: 'Изменить заметку', exact: true }).click();
  await expect(note).toHaveValue('Сдвинуть кнопку правее');
  await note.fill('Сдвинуть кнопку правее на 8px');
  await panel.locator('button[type=submit]').click();
  await expect(reworkSection).toContainText('Сдвинуть кнопку правее на 8px');

  // Reload page and verify all 4 status counts and notes persisted
  await page.reload();
  await expect(page.locator('article.artboard.active')).toBeVisible();
  await page.getByRole('button', { name: 'На одобрение', exact: true }).click();
  const reloadedPanel = page.getByRole('complementary', { name: 'Ревью макетов' });
  await expect(reloadedPanel.locator('[data-approval-section="pending_approval"] .approvals-section-toggle')).toContainText(
    'Ожидают одобрения · 0',
  );
  await expect(reloadedPanel.locator('[data-approval-section="in_progress"] .approvals-section-toggle')).toContainText(
    'В работе · 3',
  );
  await expect(reloadedPanel.locator('[data-approval-section="needs_rework"] .approvals-section-toggle')).toContainText(
    'На переделку · 2',
  );
  await expect(reloadedPanel.locator('[data-approval-section="approved"] .approvals-section-toggle')).toContainText(
    'Одобрено · 4',
  );
  await reloadedPanel.getByRole('button', { name: 'На переделку · 2', exact: true }).click();
  await expect(reloadedPanel.locator('[data-approval-section="needs_rework"]')).toContainText(
    'Сдвинуть кнопку правее на 8px',
  );

  // On a short, narrow viewport the list scrolls and the actions stay visible.
  await page.setViewportSize({ width: 320, height: 420 });
  const scroll = reloadedPanel.locator('.approvals-scroll');
  await expect.poll(() => scroll.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
  await expect(more).toBeInViewport();
  await expect(headerTrigger).toBeInViewport();
  await reloadedPanel.getByRole('button', { name: /landing desktop/ }).click();
  await more.click();
  await actions.getByRole('menuitem', { name: 'На одобрение', exact: true }).click();
  await expect(page.getByTestId('header-approvals-count')).toHaveText('1');
  await more.click();
  await actions.getByRole('menuitem', { name: 'Снять статус', exact: true }).click();
  await expect(page.getByTestId('header-approvals-count')).toHaveCount(0);
  await expect(reloadedPanel.getByRole('button', { name: 'В работе · 4', exact: true })).toBeVisible();
  await reloadedPanel.getByRole('button', { name: 'Закрыть панель ревью', exact: true }).click();
  await expect(reloadedPanel).toBeHidden();
});

test('rapid approve clicks auto-advance through pending_approval queue across canvases and stay in place on the last item', async ({
  design,
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });

  const postApproval = async (artboardId: string, body: Record<string, unknown>) => {
    const res = await fetch(
      `${design.controlOrigin}/api/working-copies/${design.workingCopyId}/artboards/${artboardId}/approval`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${design.agentToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      },
    );
    expect(res.status).toBe(200);
  };

  // Seed 3 pending_approval artboards across 3 canvases in deterministic updatedAt order
  // Queue order (updatedAt desc): admin-desktop -> app-desktop -> landing-desktop
  await postApproval('artboard-landing-desktop', { status: 'pending_approval' });
  await page.waitForTimeout(15);
  await postApproval('artboard-app-desktop', { status: 'pending_approval' });
  await page.waitForTimeout(15);
  await postApproval('artboard-admin-desktop', { status: 'pending_approval' });

  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-admin-desktop`);
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', 'artboard-admin-desktop');

  await page.getByRole('button', { name: 'На одобрение', exact: true }).click();
  const panel = page.getByRole('complementary', { name: 'Ревью макетов' });
  await expect(panel).toBeVisible();
  await expect(page.getByTestId('approvals-queue-position')).toHaveText('1 / 3');

  const approveBtn = panel.getByRole('button', { name: 'Одобрить', exact: true });

  // Submitting rework with note from an In progress item auto-advances to the next pending_approval item
  await panel.locator('[data-approval-item="artboard-app-mobile"]').click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', 'artboard-app-mobile');
  await panel.getByRole('button', { name: 'На переделку', exact: true }).click();
  const reworkInput = panel.getByRole('textbox', { name: 'Что изменить?' });
  await reworkInput.fill('Поправить отступы мобильного экрана');
  await reworkInput.press('Enter');
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', 'artboard-admin-desktop');
  await expect(page.getByTestId('approvals-queue-position')).toHaveText('1 / 3');

  // Rapid consecutive clicks: Approve #1 (admin-desktop) -> auto-advances to app-desktop -> Approve #2 -> landing-desktop
  await approveBtn.click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', 'artboard-app-desktop');
  await expect(page.locator('.workspace')).toHaveAttribute('data-canvas-id', 'canvas-app');
  await expect(page.getByTestId('approvals-queue-position')).toHaveText('1 / 2');

  await approveBtn.click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', 'artboard-landing-desktop');
  await expect(page.locator('.workspace')).toHaveAttribute('data-canvas-id', 'canvas-landing');
  await expect(page.getByTestId('approvals-queue-position')).toHaveText('1 / 1');

  // Check the fitted camera on the last pending artboard before approving it.
  await expect.poll(async () => page.evaluate(() => {
    const workspace = document.querySelector('.workspace');
    const artboard = document.querySelector('article.artboard.active .artboard-paper');
    const drawer = document.querySelector('.approvals-panel');
    if (!workspace || !artboard || !drawer) return false;
    const ws = workspace.getBoundingClientRect();
    const ab = artboard.getBoundingClientRect();
    const dr = drawer.getBoundingClientRect();
    const visibleCenterX = (ws.left + 40 + dr.left - 12) / 2;
    return Math.abs((ab.left + ab.right) / 2 - visibleCenterX) < 8;
  }), { timeout: 10_000 }).toBe(true);

  const cameraBeforeLast = await page.locator('.canvas-space').getAttribute('style');
  await approveBtn.click();
  await expect(page.locator('article.artboard.active')).toHaveAttribute('data-artboard-id', 'artboard-landing-desktop');
  await expect(panel.getByTestId('approvals-active-actions')).toContainText('Одобрено');
  await expect(page.getByTestId('header-approvals-count')).toHaveCount(0);
  await page.waitForTimeout(250);
  await expect(page.locator('.canvas-space')).toHaveAttribute('style', cameraBeforeLast ?? '');

  // Reload confirms all 3 rapid approvals persisted cleanly
  await page.reload();
  await expect(page.locator('article.artboard.active')).toBeVisible();
  await page.getByRole('button', { name: 'На одобрение', exact: true }).click();
  await expect(panel.locator('[data-approval-section="pending_approval"] .approvals-section-toggle')).toContainText('Ожидают одобрения · 0');
  await expect(panel.locator('[data-approval-section="approved"] .approvals-section-toggle')).toContainText('Одобрено · 3');
});
