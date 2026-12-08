import { test, expect } from './fixture.js';
import { alpha, beta } from '../fixtures/t3code.js';
import { canvasUrl, chooseT3, desktopBoard, requireT3 } from './agent-delivery-steps.js';
import { boardDiscussions, chooseMode, openReview, savedRevision } from './revision-steps.js';

test.use({ t3Enabled: true });

test('quick rework preserves the draft through the nested picker and retries delivery without saving approval twice', async ({ design, page }, testInfo) => {
  const t3 = requireT3(design);
  await page.goto(canvasUrl(design));
  await expect(page.locator('article.active iframe')).toBeVisible();
  await page.getByRole('button', { name: 'На одобрение', exact: true }).click();
  const panel = page.getByRole('complementary', { name: 'Ревью макетов' });
  await panel.getByTestId('approval-quick-rework-' + desktopBoard).click();
  const quick = page.getByTestId('approval-quick-rework-popover');
  const composer = quick.locator('.approvals-note');
  await expect(composer).toHaveCSS('animation-name', 'none');
  await expect(composer).toHaveCSS('translate', 'none');
  await expect(composer).toHaveCSS('transform', 'none');
  const note = quick.getByRole('textbox');
  await note.fill('Keep the original layout');
  await note.press('Shift+Enter');
  await note.press('End');
  await note.pressSequentially('Align the secondary action');
  await note.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  expect(await t3.sends()).toHaveLength(0);
  const trigger = quick.locator('.agent-delivery-picker > button');
  await trigger.click();
  const picker = page.getByTestId('agent-target-picker');
  await expect(picker.getByRole('radio', { name: new RegExp(alpha) })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(picker).toBeHidden();
  await expect(quick).toBeVisible();
  await expect(note).toHaveValue('Keep the original layout\nAlign the secondary action');
  await chooseT3(page, quick, alpha);
  await page.screenshot({ path: testInfo.outputPath('t3-quick-rework.png') });
  const writes: string[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && (/\/design_set_artboard_approval$|\/approval-comment$|\/dispatch-agent$/.test(request.url()))) writes.push(request.url());
  });
  await page.route('**/api/comments/*/dispatch-agent', async route => {
    await t3.configure({ readFailure: true });
    await route.continue();
  }, { times: 1 });
  await note.press('Enter');
  await expect(quick).toBeHidden();
  await expect(panel.locator('.approval-delivery-history')).toHaveCount(0);
  await expect(panel.getByRole('link', { name: 'Открыть обсуждение' })).toHaveCount(0);
  await panel.getByRole('button', { name: 'Закрыть панель ревью' }).click();
  await page.locator('article.artboard.active .artboard-approval-chip').click();
  const inline = page.getByRole('dialog', { name: 'Статус одобрения макета' });
  await expect(inline.getByRole('link', { name: 'Открыть обсуждение' })).toBeVisible();
  await expect(inline.getByText('Не доставлено', { exact: true })).toBeVisible();
  await t3.configure();
  await inline.getByRole('button', { name: 'Повторить', exact: true }).click();
  await expect(inline.getByText('Принято · T3 Code · Design review')).toBeVisible();
  expect(writes.filter(url => url.endsWith('/design_set_artboard_approval'))).toHaveLength(1);
  expect(writes.filter(url => url.endsWith('/approval-comment'))).toHaveLength(1);
  expect((await t3.sends())[0]?.body).toContain('> Keep the original layout\n> Align the secondary action');
  expect((await t3.sends())[0]?.body).toContain('artboardId=' + desktopBoard);
});

test('inline approval keeps a note while switching target and links its one queued discussion', async ({ design, page }, testInfo) => {
  const t3 = requireT3(design);
  await page.goto(canvasUrl(design));
  const chip = page.locator('article.artboard.active .artboard-approval-chip');
  const inline = page.getByRole('dialog', { name: 'Статус одобрения макета' });
  const approval = '**/api/operations/design_set_artboard_approval';
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(approval, async route => {
    await held;
    await route.continue();
  }, { times: 1 });
  const received = page.waitForRequest(approval);
  try {
    await chip.click();
    await inline.getByRole('button', { name: 'В работе', exact: true }).click();
    await received;
    await expect(chip).toHaveAttribute('data-approval-status', 'in_progress');
    expect(await t3.sends()).toEqual([]);
    await chip.click();
    const openNote = inline.getByRole('button', { name: 'Заметка…', exact: true });
    await openNote.click();
    await expect(openNote).toBeDisabled();
    await expect(inline.getByRole('textbox')).toHaveCount(0);
  } finally {
    release();
  }
  const note = inline.getByRole('textbox', { name: 'Заметка к статусу' });
  await note.fill('Inline approval note for the busy thread');
  await chooseT3(page, inline, beta);
  await expect(note).toHaveValue('Inline approval note for the busy thread');
  await expect(page.frameLocator('article.artboard.active iframe').getByRole('button', { name: 'Start your workspace' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('t3-inline-approval.png') });
  await note.press('Enter');
  await expect(inline).toBeHidden();
  await expect.poll(async () => (await t3.sends()).map(item => item.id)).toEqual([beta]);
  await chip.click();
  await expect(inline.getByRole('link', { name: 'Открыть обсуждение' })).toBeVisible();
  await expect(inline.getByText('В очереди · T3 Code · Design review')).toBeVisible();
  await expect(inline.getByRole('button', { name: 'Повторить', exact: true })).toHaveCount(0);
});

test('inline rework honours the saved opt-out after reload and still allows explicit agent delivery', async ({ design, page }) => {
  const t3 = requireT3(design);
  const { panel } = await openReview(page, design);
  await panel.getByTestId('approval-quick-rework-' + desktopBoard).click();
  const quick = page.getByTestId('approval-quick-rework-popover');
  await chooseT3(page, quick, alpha);
  const requested = page.waitForResponse(response => response.url().endsWith('/agent-targets/select') &&
    response.request().postDataJSON()?.requested === false);
  await quick.getByRole('checkbox', { name: 'Отправить агенту' }).uncheck();
  expect((await requested).ok()).toBe(true);
  await page.reload();

  const chip = page.locator('article.artboard.active .artboard-approval-chip');
  const inline = page.getByRole('dialog', { name: 'Статус одобрения макета' });
  async function openRework() {
    await chip.click();
    await inline.getByRole('button', { name: 'На переделку', exact: true }).click();
  }
  await openRework();
  const note = inline.getByRole('textbox', { name: 'Что поправить?' });
  await note.fill('Keep this revision local');
  await inline.getByRole('button', { name: 'Способ отправки' }).click();
  await expect(page.getByRole('menuitemradio', { name: 'Отправить агенту' })).toBeEnabled();
  await expect(page.getByRole('menuitemradio', { name: 'Только на переделку' })).toBeChecked();
  await page.keyboard.press('Escape');
  await note.press('Enter');
  await expect(inline).toBeHidden();
  expect((await savedRevision(design))?.note).toBe('Keep this revision local');
  expect(await t3.sends()).toEqual([]);
  expect(await boardDiscussions(design)).toEqual([]);

  await openRework();
  await note.fill('');
  await chooseMode(inline, 'Сохранить в пул');
  await expect(inline.getByRole('button', { name: 'В пул', exact: true })).toBeDisabled();
  await chooseMode(inline, 'Отправить агенту');
  await expect(inline.getByRole('button', { name: 'Отправить', exact: true })).toBeDisabled();
  await note.fill('Send a revision when explicitly requested');
  await note.press('Enter');
  await expect(inline).toBeHidden();
  await expect.poll(async () => (await t3.sends()).map(item => item.id)).toEqual([alpha]);
  expect(await boardDiscussions(design)).toHaveLength(1);
});

test('reuses the saved approval operation and original target after its response is lost', async ({ design, page }) => {
  const t3 = requireT3(design);
  await page.goto(canvasUrl(design));
  const chip = page.locator('article.artboard.active .artboard-approval-chip');
  await chip.click();
  const inline = page.getByRole('dialog', { name: 'Статус одобрения макета' });
  await inline.getByRole('button', { name: 'В работе', exact: true }).click();
  await chip.click();
  await inline.getByRole('button', { name: 'Заметка…', exact: true }).click();
  const note = inline.getByRole('textbox', { name: 'Заметка к статусу' });
  await note.fill('One persisted note through a lost approval response');
  await chooseT3(page, inline, alpha);
  const approval = '**/api/operations/design_set_artboard_approval';
  let originalBody: unknown;
  await page.route(approval, async route => {
    originalBody = route.request().postDataJSON();
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  }, { times: 1 });
  await note.press('Enter');
  await expect(inline.getByRole('button', { name: 'Повторить', exact: true })).toBeEnabled();
  await chooseT3(page, inline, beta);
  const second = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/design_set_artboard_approval'));
  await inline.getByRole('button', { name: 'Повторить', exact: true }).click();
  expect((await second).postDataJSON()).toEqual(originalBody);
  await expect.poll(async () => (await t3.sends()).map(item => item.id)).toEqual([alpha]);
  await expect(inline.getByRole('link', { name: 'Открыть обсуждение' })).toHaveCount(1);
});
