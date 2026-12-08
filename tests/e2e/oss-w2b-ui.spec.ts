import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { test, expect } from './fixture.js';
import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1cAAAAASUVORK5CYII=',
  'base64',
);

test('W2B Home: flat rows, componentDirs CRUD, inline MCP settings modal, IDE dot, and 0 native selects', async ({
  design,
  page,
}) => {
  await mkdir(path.join(design.root, 'src', 'shared-ui'), { recursive: true });

  let mockDetected = false;
  await page.route('**/api/ide-status', route => route.fulfill({
    json: { ok: true, data: mockDetected ? ['orca'] : [] },
  }));

  await page.goto(design.controlOrigin);
  await expect(page.getByRole('heading', { name: 'Ваши проекты' })).toBeVisible();

  // 0 native <select> and <datalist> on Home and inside "Новый проект" modal
  await expect(page.locator('select, datalist')).toHaveCount(0);
  await page.getByRole('button', { name: 'Добавить', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Новый проект' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.locator('select, datalist')).toHaveCount(0);
  await page.getByRole('button', { name: 'Отмена' }).click();

  // MCP settings sits to the right of the IDE indicator and opens its inline modal.
  const mcpBtn = page.getByTestId('home-mcp-settings-btn');
  const ideDot = page.getByTestId('ide-status-indicator');
  await expect(mcpBtn).toBeVisible();
  await expect(ideDot).toBeVisible();
  const [mcpBox, ideBox] = await Promise.all([mcpBtn.boundingBox(), ideDot.boundingBox()]);
  expect(mcpBox && ideBox && ideBox.x + ideBox.width <= mcpBox.x + 2).toBe(true);
  await expect(ideDot).toHaveAttribute('data-ide-status', 'none');
  await expect(ideDot).toHaveAccessibleName('IDE не подключена');
  await ideDot.hover();
  await expect(page.getByTestId('ide-picker-popover')).toContainText('helpra-design bridge');
  await page.mouse.move(16, 140);
  await expect(page.getByTestId('ide-picker-popover')).toBeHidden();

  const urlBeforeMcp = page.url();
  await mcpBtn.click();
  const mcpDialog = page.getByTestId('mcp-settings-dialog');
  await expect(mcpDialog).toBeVisible();
  expect(page.url()).toBe(urlBeforeMcp);
  const tabs = await mcpDialog.getByRole('tab').allTextContents();
  expect(tabs).toEqual(['Claude', 'Codex', 'Cursor', 'JSON']);
  await mcpDialog.getByRole('tab', { name: 'Codex' }).click();
  const config = mcpDialog.getByRole('tabpanel', { name: 'Codex' }).locator('.motion-tab-content:not(.motion-tab-outgoing) code');
  await expect(config).toContainText('[mcp_servers.helpra-design]');
  await mcpDialog.getByRole('button', { name: 'Закрыть' }).click();

  // Expand project card: flat Design System & Components sections between Design System and Canvases
  const item = page.locator(`[data-working-copy-id="${design.workingCopyId}"]`);
  await item.locator('.project-row-trigger').click();
  const sections = await item.locator('[data-project-section]').evaluateAll((els) =>
    els.map((el) => el.getAttribute('data-project-section')),
  );
  expect(sections).toEqual(['design-system', 'components', 'canvases']);
  await expect(item.locator('.project-linked-system')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');

  // Add component folder via + Добавить папку and remove via ×
  // Also verify RMB context menu inside modal <dialog> renders in top-layer ABOVE dialog and is clickable!
  await item.getByTestId('add-component-folder-btn').click();
  const folderInput = page.getByPlaceholder('src/components/shared');
  await folderInput.fill('src/shared-ui');
  await folderInput.click({ button: 'right' });
  const modalCtxMenu = page.getByTestId('helpra-context-menu');
  await expect(modalCtxMenu).toBeVisible();
  const selectAllBtn = modalCtxMenu.getByRole('menuitem', { name: /Выделить всё/ });
  const selectAllBox = await selectAllBtn.boundingBox();
  if (!selectAllBox) throw new Error('missing modal context menu item bounds');
  const hitIsMenuItem = await page.evaluate(({ x, y }) => {
    const hit = document.elementFromPoint(x, y);
    return Boolean(hit?.closest('[data-testid="helpra-context-menu"]'));
  }, { x: selectAllBox.x + selectAllBox.width / 2, y: selectAllBox.y + selectAllBox.height / 2 });
  expect(hitIsMenuItem).toBe(true);
  await selectAllBtn.click();
  await expect(modalCtxMenu).toHaveCount(0);
  await page.getByRole('button', { name: 'Сохранить' }).click();
  const dirRow = item.locator('[data-component-dir="src/shared-ui"]');
  await expect(dirRow).toBeVisible();
  await expect(dirRow).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await dirRow.getByRole('button', { name: /Удалить папку/ }).click();
  await expect(dirRow).toHaveCount(0);

  // Check green IDE dot + session picker popover when IDE detected
  mockDetected = true;
  await page.reload();
  await expect(ideDot).toHaveAttribute('data-ide-status', 'detected');
  await ideDot.click();
  await expect(page.getByTestId('ide-picker-popover')).toBeVisible();
  await expect(page.getByTestId('ide-picker-popover')).toContainText('Orca');
});

test('W2B Canvas: 7-tool toolbar, Ghost Placement + Smart Guides, Ctrl+C/V, Properties + Reference, Dot Grid, Portal z-index, Pin fallback, Attachments & Native RMB Menu', async ({
  design,
  page,
}) => {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`);
  await expect(page.locator('article.artboard.active')).toBeVisible();

  // 0 native <select> / <datalist> on canvas
  await expect(page.locator('select, datalist')).toHaveCount(0);

  // Dot grid toggle in ZoomControls pill
  const workspace = page.locator('.workspace');
  const dotToggle = page.getByTestId('toggle-dot-grid');
  await expect(workspace).toHaveAttribute('data-dot-grid', 'true');
  await dotToggle.click();
  await expect(workspace).toHaveAttribute('data-dot-grid', 'false');
  await dotToggle.click();
  await expect(workspace).toHaveAttribute('data-dot-grid', 'true');

  // 7th toolbar button: Add artboard -> Ghost Placement + Smart Guides -> LMB materializes new artboard
  const initialCount = await page.locator('article.artboard').count();
  await page.getByTestId('tool-add-artboard').click();
  await expect(page.getByTestId('ghost-artboard')).toBeVisible();
  // Esc cancels ghost placement without creating
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('ghost-artboard')).toHaveCount(0);

  // The explicit placement command lets the user choose where the clone goes.
  const activeFrame = page.locator('article.artboard.active');
  await activeFrame.locator('.frame-title').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Клонировать призраком' }).click();
  await expect(page.getByTestId('ghost-artboard')).toHaveAttribute('data-ghost-kind', 'clone');
  const wsBox = await workspace.boundingBox();
  if (!wsBox) throw new Error('missing workspace bounds');
  const placementPoint = { x: wsBox.x + wsBox.width - 260, y: wsBox.y + 600 };
  await page.mouse.move(placementPoint.x, placementPoint.y);
  const savedClone = page.waitForResponse('**/api/operations/design_duplicate_artboard');
  await page.mouse.click(placementPoint.x, placementPoint.y);
  await expect(page.locator('article.artboard')).toHaveCount(initialCount + 1, { timeout: 15_000 });
  expect((await savedClone).ok()).toBe(true);
  await expect(page.locator('article.active').getByTestId('artboard-clone-btn')).toBeEnabled();

  // Ctrl+C / Ctrl+V duplicates selected artboard
  const countBeforeCopy = await page.locator('article.artboard').count();
  await page.keyboard.press('Control+c');
  await page.keyboard.press('Control+v');
  await expect(page.locator('article.artboard')).toHaveCount(countBeforeCopy + 1, { timeout: 15_000 });

  // Right panel "Свойства" (O02): toggle Reference + note -> badge appears on artboard + 0 selects + resize: none
  await page.getByRole('button', { name: 'Свойства', exact: true }).click();
  const inspector = page.getByTestId('minimal-inspector');
  await expect(inspector).toBeVisible();
  await expect(inspector.locator('select, datalist')).toHaveCount(0);
  await inspector.getByTestId('inspector-reference-toggle').click();
  const refNote = inspector.getByTestId('inspector-reference-note');
  await expect(refNote).toBeVisible();
  await expect(refNote).toHaveCSS('resize', 'none');
  await refNote.fill('Эталон главной сетки');
  await refNote.blur();
  await expect(page.locator('article.artboard.active [data-testid="artboard-reference-badge"]')).toBeVisible();
  await inspector.getByRole('button', { name: 'Закрыть панель' }).click();

  // Native RMB context menu on empty canvas & ApprovalsPanel row
  await page.mouse.click(wsBox.x + 12, wsBox.y + wsBox.height - 80, { button: 'right' });
  const ctxMenu = page.getByTestId('helpra-context-menu');
  await expect(ctxMenu).toBeVisible();
  await expect(ctxMenu).toContainText('Новый макет');
  await expect(ctxMenu).toContainText('Сетка точек');
  await page.keyboard.press('Escape');
  await expect(ctxMenu).toHaveCount(0);

  // ApprovalsPanel: quick ✓/↩ buttons, native RMB menu, image attachment in "Что поправить?"
  await page.getByRole('button', { name: 'На одобрение', exact: true }).click();
  const approvalsPanel = page.getByRole('complementary', { name: 'Ревью макетов' });
  await expect(approvalsPanel).toBeVisible();
  await expectCompactPopup(approvalsPanel, 'dark', 'lift');
  const firstRow = approvalsPanel.locator('.approval-row').first();
  await firstRow.click({ button: 'right' });
  await expect(ctxMenu).toBeVisible();
  await expect(ctxMenu).toContainText('Одобрить');
  await expect(ctxMenu).toContainText('На переделку');
  await expect(ctxMenu).toContainText('Перейти к макету');
  await page.keyboard.press('Escape');

  // Attach PNG in "Что поправить?" inside ApprovalsPanel — verify submit stays blocked while PNG upload is in flight!
  let releaseUpload: (() => void) | null = null;
  const uploadHeld = new Promise<void>((resolve) => {
    releaseUpload = resolve;
  });
  let interceptOnce = true;
  await page.route('**/api/operations/design_upload_review_attachment', async (route) => {
    if (interceptOnce) {
      interceptOnce = false;
      await uploadHeld;
    }
    await route.continue();
  });
  await firstRow.locator('.approval-quick-btn.rework').click();
  const quickRework = page.getByTestId('approval-quick-rework-popover');
  const reworkFileInput = quickRework.locator('input[type="file"]');
  const saveNoteBtn = quickRework.getByRole('button', { name: 'Отправить' });
  await quickRework.getByPlaceholder('Что изменить?').fill('Поправить отступ');
  await reworkFileInput.setInputFiles({
    name: 'rework-bug.png',
    mimeType: 'image/png',
    buffer: TINY_PNG,
  });
  await expect(quickRework.getByTestId('review-attachment-uploading')).toBeVisible();
  await expect(saveNoteBtn).toBeDisabled();
  releaseUpload!();
  await expect(quickRework.getByTestId('review-attachment-drafts').locator('img')).toHaveCount(1);
  await expect(saveNoteBtn).toBeEnabled();
  await saveNoteBtn.click();
  await page.unroute('**/api/operations/design_upload_review_attachment');

  // Comment popover renders in top document.body portal strictly ABOVE ApprovalsPanel (z-index 300 > 100)
  // AND supports attaching PNG photo via 📎
  const landingFrame = page.locator('article[data-artboard-id="artboard-landing-desktop"]');
  const heading = landingFrame.frameLocator('iframe').locator('[data-design-id="hero-title"]');
  await expect(heading).toBeVisible();
  await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
  const headingBox = await heading.boundingBox();
  if (!headingBox) throw new Error('missing heading bounds');
  await page.mouse.click(headingBox.x + headingBox.width * 0.4, headingBox.y + headingBox.height * 0.5);

  const commentPortal = page.locator('[data-comment-portal="true"]');
  await expect(commentPortal).toBeVisible();
  const zIndices = await page.evaluate(() => {
    const portal = document.querySelector('[data-comment-portal="true"]');
    const panel = document.querySelector('.approvals-panel');
    return {
      portalParent: portal?.parentElement?.tagName,
      portalZ: portal ? Number(getComputedStyle(portal).zIndex) : 0,
      panelZ: panel ? Number(getComputedStyle(panel).zIndex) : 0,
    };
  });
  expect(zIndices.portalParent).toBe('BODY');
  expect(zIndices.portalZ).toBeGreaterThan(zIndices.panelZ);

  await commentPortal.locator('input[type="file"]').setInputFiles({
    name: 'comment-shot.png',
    mimeType: 'image/png',
    buffer: TINY_PNG,
  });
  await expect(commentPortal.getByTestId('review-attachment-drafts').locator('img')).toHaveCount(1);
  await commentPortal.getByRole('textbox', { name: 'Текст комментария' }).fill('Комментарий со скриншотом');
  await commentPortal.getByRole('button', { name: 'Добавить комментарий' }).click();
  const threadCard = page.locator('.canvas-thread-popup');
  await expect(threadCard).toBeVisible();
  await expect(page.locator('.comment-pin')).toHaveCount(1, { timeout: 10_000 });
  await expect(page.locator('.frame-comment-pins')).toHaveCount(0);

  await expect(threadCard.getByTestId('review-attachment-gallery').locator('img')).toHaveCount(1);
  await threadCard.getByRole('textbox', { name: 'Ответ в обсуждении' }).press('Escape');
  await expect(threadCard).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Оставить комментарий', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Оставить комментарий', exact: true })).toHaveAttribute('aria-pressed', 'false');

  // Native RMB context menu on artboard header (.frame-title) opens ARTBOARD menu (not canvas menu)
  await landingFrame.locator('.frame-title').click({ button: 'right' });
  await expect(ctxMenu).toBeVisible();
  await expect(ctxMenu).toContainText('Дублировать рядом');
  await expect(ctxMenu).toContainText('Копировать макет');
  await expect(ctxMenu).not.toContainText('Новый макет');
  await page.keyboard.press('Escape');
  await expect(ctxMenu).toHaveCount(0);

  // Native RMB context menu forwarded from inside artboard iframe preview
  const drag = { x: 36, y: 24 };
  const previewPoint = await landingFrame.locator('iframe').evaluate((iframe, delta) => {
    const { x, y, width, height } = iframe.getBoundingClientRect();
    // The duplicates created earlier can overlap the original preview.
    const point = [0.25, 0.5, 0.75].map(ratio => ({ x: x + width * ratio, y: y + height / 2 }))
      .find(point => document.elementFromPoint(point.x, point.y) === iframe &&
        document.elementFromPoint(point.x + delta.x, point.y + delta.y) === iframe);
    if (!point) throw new Error('No exposed drag area in the original preview');
    return point;
  }, drag);
  await page.mouse.click(previewPoint.x, previewPoint.y, { button: 'right' });
  await expect(ctxMenu).toBeVisible();
  await expect(ctxMenu).toContainText('Дублировать рядом');
  await expect(ctxMenu).toContainText('Копировать макет');
  await page.keyboard.press('Escape');
  await expect(ctxMenu).toHaveCount(0);

  // Right-drag inside artboard iframe pans canvas and NEVER leaves context menu open
  const beforeDragTransform = await page.locator('.canvas-space').getAttribute('style');
  await page.mouse.move(previewPoint.x, previewPoint.y);
  await page.mouse.down({ button: 'right' });
  await page.mouse.move(previewPoint.x + drag.x, previewPoint.y + drag.y, { steps: 4 });
  await page.mouse.up({ button: 'right' });
  await expect(page.locator('.canvas-space')).not.toHaveAttribute('style', beforeDragTransform ?? '');
  await expect(ctxMenu).toHaveCount(0);

  // Iframe editable cut/paste safety:
  // 1) Failed clipboard.writeText (NotAllowedError) does NOT delete selected text
  // 2) Delayed clipboard.readText paste for field `first` is cancelled if menu opens on `second`
  await landingFrame.frameLocator('iframe').locator('body').evaluate((body) => {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'position:fixed;left:16px;top:16px;z-index:99999;display:flex;gap:8px;background:#fff;padding:8px';
    const first = document.createElement('textarea');
    first.id = 'w2b-edit-first';
    first.value = 'abcdef';
    const second = document.createElement('input');
    second.id = 'w2b-edit-second';
    second.value = 'second';
    wrap.append(first, second);
    body.append(wrap);
  });
  await page.evaluate(() => {
    const state = {
      rejectWrite: true,
      resolveRead: null as ((val: string) => void) | null,
    };
    (window as unknown as { __w2bClip: typeof state }).__w2bClip = state;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: () =>
          state.rejectWrite
            ? Promise.reject(new DOMException('Denied', 'NotAllowedError'))
            : Promise.resolve(),
        readText: () =>
          new Promise<string>((resolve) => {
            state.resolveRead = resolve;
          }),
      },
    });
  });

  const editFirst = landingFrame.frameLocator('iframe').locator('#w2b-edit-first');
  const editSecond = landingFrame.frameLocator('iframe').locator('#w2b-edit-second');
  await editFirst.evaluate((el) => {
    const ta = el as HTMLTextAreaElement;
    ta.focus();
    ta.setSelectionRange(0, ta.value.length);
  });
  await editFirst.click({ button: 'right' });
  await expect(ctxMenu).toBeVisible();
  await ctxMenu.getByRole('menuitem', { name: /Вырезать/ }).click();
  await page.waitForTimeout(80);
  expect(await editFirst.inputValue()).toBe('abcdef');

  // Delayed paste from first cancelled when user opens context menu on second
  await editFirst.fill('first');
  await editFirst.evaluate((el) => {
    const ta = el as HTMLTextAreaElement;
    ta.focus();
    ta.setSelectionRange(5, 5);
  });
  await editFirst.click({ button: 'right' });
  await expect(ctxMenu).toBeVisible();
  await ctxMenu.getByRole('menuitem', { name: /Вставить/ }).click();
  await editSecond.evaluate((el) => {
    const inp = el as HTMLInputElement;
    inp.focus();
    inp.setSelectionRange(6, 6);
  });
  await editSecond.click({ button: 'right' });
  await expect(ctxMenu).toBeVisible();
  await page.evaluate(() => {
    const state = (window as unknown as { __w2bClip: { resolveRead: ((v: string) => void) | null } }).__w2bClip;
    state.resolveRead?.(' inserted');
  });
  await page.waitForTimeout(80);
  expect(await editFirst.inputValue()).toBe('first');
  expect(await editSecond.inputValue()).toBe('second');
  await page.keyboard.press('Escape');

  // Empty clipboard paste ('') is a no-op and preserves selected text
  await editFirst.fill('abcdef');
  await editFirst.evaluate((el) => {
    const ta = el as HTMLTextAreaElement;
    ta.focus();
    ta.setSelectionRange(1, 4);
  });
  await editFirst.click({ button: 'right' });
  await expect(ctxMenu).toBeVisible();
  await ctxMenu.getByRole('menuitem', { name: /Вставить/ }).click();
  await page.evaluate(() => {
    const state = (window as unknown as { __w2bClip: { resolveRead: ((v: string) => void) | null } }).__w2bClip;
    state.resolveRead?.('');
  });
  await page.waitForTimeout(60);
  expect(await editFirst.inputValue()).toBe('abcdef');

  // Delayed iframe paste cancelled when main-window context menu opens on artboard header
  await editFirst.evaluate((el) => {
    const ta = el as HTMLTextAreaElement;
    ta.focus();
    ta.setSelectionRange(1, 4);
  });
  await editFirst.click({ button: 'right' });
  await expect(ctxMenu).toBeVisible();
  await ctxMenu.getByRole('menuitem', { name: /Вставить/ }).click();
  await landingFrame.locator('.frame-title').click({ button: 'right' });
  await expect(ctxMenu).toBeVisible();
  await page.evaluate(() => {
    const state = (window as unknown as { __w2bClip: { resolveRead: ((v: string) => void) | null } }).__w2bClip;
    state.resolveRead?.('ONE');
  });
  await page.waitForTimeout(60);
  expect(await editFirst.inputValue()).toBe('abcdef');
  await page.keyboard.press('Escape');

  // Delayed iframe paste cancelled when focus moves to main-window inspector input (and inspector keeps focus)
  await landingFrame.locator('.frame-title').click();
  await page.getByRole('button', { name: 'Свойства', exact: true }).click();
  const inspectorName = page.getByTestId('inspector-artboard-name');
  await expect(inspectorName).toBeVisible();
  await editFirst.evaluate((el) => {
    const ta = el as HTMLTextAreaElement;
    ta.focus();
    ta.setSelectionRange(1, 4);
  });
  await editFirst.click({ button: 'right' });
  await expect(ctxMenu).toBeVisible();
  await ctxMenu.getByRole('menuitem', { name: /Вставить/ }).click();
  await inspectorName.focus();
  await page.evaluate(() => {
    const state = (window as unknown as { __w2bClip: { resolveRead: ((v: string) => void) | null } }).__w2bClip;
    state.resolveRead?.('TWO');
  });
  await page.waitForTimeout(60);
  expect(await editFirst.inputValue()).toBe('abcdef');
  await expect(inspectorName).toBeFocused();
});
