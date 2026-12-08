import sharp from 'sharp';
import { z } from 'zod';
import { artboardSchema } from '../../src/contracts/project.js';
import { reviewImageSchema } from '../../src/contracts/review-image.js';
import { workflowReviewSchema } from '../../src/contracts/workflow.js';
import { alpha } from '../fixtures/t3code.js';
import { fillApprovalReceiptWindow, renameApprovalNeighbor } from '../fixtures/approval-source-edit.js';
import { desktopBoard, requireT3, t3Target } from './agent-delivery-steps.js';
import { test, expect, type DesignScenario } from './fixture.js';
import { boardDiscussions, chooseMode, chooseRevisionAgent, openReview, otherBoard, savedRevision } from './revision-steps.js';
import { applySchema } from './schemas.js';
import { threadSchema } from './comments.js';

const approvalRoute = '**/api/operations/design_set_artboard_approval';
const failedWrite = { status: 503, json: { ok: false, error: { code: 'service_unavailable', message: 'Temporary fixture failure' } } };

async function photo(index: number) {
  const buffer = await sharp({ create: { width: index + 2, height: 3, channels: 3, background: '#a07040' } }).png().toBuffer();
  return { name: 'layout-' + index + '.png', mimeType: 'image/png', buffer };
}

async function saveBoard(design: DesignScenario, input: Record<string, unknown>, artboardId = desktopBoard) {
  const response = await design.client.request('/api/operations/design_set_artboard_approval', {
    workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision, artboardId, ...input,
  });
  expect(response.status, 'Fixture approval write').toBe(200);
}

async function editSource(design: DesignScenario) {
  const result = await design.client.operation('design_mutate_topology',
    renameApprovalNeighbor(design.workingCopyId, design.contentRevision, 'Source updated during review'), applySchema);
  expect(result.contentRevision).not.toBe(design.contentRevision);
  return result.contentRevision;
}

test('keeps the edited note and refreshes concurrently added photos before resaving', async ({ design, page }) => {
  const { form, open } = await openReview(page, design);
  const upload = async (index: number) => {
    const file = await photo(index);
    return design.client.operation('design_upload_review_attachment', {
      workingCopyId: design.workingCopyId, fileName: file.name, mimeType: file.mimeType, base64: file.buffer.toString('base64'),
    }, reviewImageSchema);
  };
  const original = await upload(0);
  const concurrent = await upload(1);
  await saveBoard(design, { status: 'needs_rework', note: 'Initial note', attachmentIds: [original.id] });
  await open();
  const images = form.getByTestId('review-attachment-drafts').locator('img');
  await expect(images).toHaveCount(1);
  const note = form.getByRole('textbox');
  await note.fill('Text typed in the open draft');
  await saveBoard(design, { status: 'needs_rework', note: 'Parallel edit', attachmentIds: [original.id, concurrent.id] });
  const save = form.getByRole('button', { name: 'Сохранить', exact: true });
  const rejected = page.waitForResponse(response => response.url().endsWith('/design_set_artboard_approval') && response.status() === 409);
  await save.click();
  await rejected;
  await expect(form.getByRole('alert')).toContainText('Ревизию изменили');
  await expect(note).toHaveValue('Text typed in the open draft');
  await expect(images).toHaveCount(2);
  expect(await savedRevision(design)).toMatchObject({ note: 'Parallel edit', attachmentIds: [original.id, concurrent.id] });
  await save.click();
  await expect(form).toBeHidden();
  expect(await savedRevision(design)).toMatchObject({ note: 'Text typed in the open draft', attachmentIds: [original.id, concurrent.id] });
});

test.describe('revision recovery with an agent', () => {
  test.use({ t3Enabled: true });

  test('shows a failed server delivery in Review and retries the same message and target', async ({ design, page }) => {
    const { panel, form, open } = await openReview(page, design);
    await open();
    await chooseRevisionAgent(form);
    const t3 = requireT3(design);
    await page.route('**/dispatch-agent', async route => {
      await t3.configure({ readFailure: true });
      await route.continue();
    }, { times: 1 });
    await form.getByRole('textbox').fill('Keep this approval discussion on its original agent');
    const dispatch = page.waitForResponse('**/dispatch-agent');
    await form.getByRole('button', { name: 'Отправить', exact: true }).click();
    const first = await dispatch;
    expect(first.status()).toBe(200);
    await expect(form).toBeHidden();
    const receipt = panel.locator('.comment-delivery-status');
    await expect(receipt).toHaveAttribute('data-delivery-status', 'failed');
    await expect(receipt.getByRole('alert')).toHaveText('Не доставлено');
    expect(await t3.sends()).toHaveLength(0);
    await open();
    await expect(form.locator('.comment-delivery-status')).toHaveAttribute('data-delivery-status', 'failed');
    await form.getByRole('button', { name: 'Закрыть форму переделки' }).click();
    await t3.configure();
    const retry = page.waitForResponse('**/dispatch-agent');
    await receipt.getByRole('button', { name: 'Повторить', exact: true }).click();
    const retried = await retry;
    expect(retried.url()).toBe(first.url());
    expect(z.object({ messageId: z.string() }).parse(retried.request().postDataJSON()))
      .toEqual(z.object({ messageId: z.string() }).parse(first.request().postDataJSON()));
    await expect(receipt).toHaveAttribute('data-delivery-status', 'accepted');
    expect((await t3.sends()).map(item => item.id)).toEqual([alpha]);
    expect(await boardDiscussions(design)).toHaveLength(1);
  });

  test('opens an editable current revision after a verified terminal materialization conflict', async ({ design, page }) => {
    const { panel, form, open } = await openReview(page, design);
    await open();
    await chooseRevisionAgent(form);
    const note = form.getByRole('textbox');
    await note.fill('Saved revision that will be superseded');
    await page.route('**/approval-comment', route => route.fulfill(failedWrite), { times: 1 });
    await form.getByRole('button', { name: 'Отправить', exact: true }).click();
    const retry = form.getByRole('button', { name: 'Повторить', exact: true });
    await expect(retry).toBeEnabled();
    expect((await savedRevision(design))?.note).toBe('Saved revision that will be superseded');
    await saveBoard(design, { status: 'needs_rework', note: 'A newer revision from another editor' });
    const conflict = page.waitForResponse(response => response.url().endsWith('/approval-comment') && response.status() === 409);
    await retry.click();
    await conflict;
    await expect(form.getByRole('alert')).toContainText('Эта заметка не была отправлена');
    await expect(retry).toHaveCount(0);
    await form.getByRole('button', { name: 'Закрыть форму переделки' }).click();
    await panel.getByRole('button', { name: 'Открыть актуальную ревизию' }).click();
    await expect(note).toBeEditable();
    await expect(note).toHaveValue('A newer revision from another editor');
    await note.fill('Fresh revision after the conflict');
    await chooseMode(form, 'Только на переделку');
    await form.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(form).toBeHidden();
    expect((await savedRevision(design))?.note).toBe('Fresh revision after the conflict');
    expect(await boardDiscussions(design)).toHaveLength(0);
    expect(await requireT3(design).sends()).toHaveLength(0);
  });

  for (const writer of ['V1', 'local Workflow V2'] as const) {
    test(`unlocks a reopened draft after an interrupted approval, a source edit and a ${writer} save`, async ({ design, page }) => {
      const { form, panel, open } = await openReview(page, design);
      const priorNote = 'Original V1 note';
      await saveBoard(design, { status: 'needs_rework', note: priorNote });
      await open();
      await chooseRevisionAgent(form);
      const note = form.getByRole('textbox');
      await note.fill('This note was interrupted before the server write');
      await page.route(approvalRoute, route => route.fulfill(failedWrite), { times: 1 });
      const firstResponse = page.waitForResponse(approvalRoute);
      await form.getByRole('button', { name: 'Отправить', exact: true }).click();
      const failed = await firstResponse;
      expect(failed.status()).toBe(503);
      const original = z.object({ operationId: z.string() }).parse(failed.request().postDataJSON());
      const retry = form.getByRole('button', { name: 'Повторить', exact: true });
      await expect(retry).toBeEnabled();
      expect((await savedRevision(design))?.note).toBe(priorNote);
      await form.getByRole('button', { name: 'Закрыть форму переделки' }).click();
      const expectedRevision = await editSource(design);
      const newerNote = 'New note written after the interruption';
      if (writer === 'local Workflow V2') {
        const scope = { workingCopyId: design.workingCopyId };
        const workflow = await design.client.operation('design_get_artboard_workflow', scope, workflowReviewSchema);
        await design.client.operation('design_set_artboard_workflow', { ...scope, artboardIds: [desktopBoard],
          statusId: 'needs_rework', note: newerNote, operationId: 'concurrent-v2-save', expectedRevision,
          expectedReviewRevision: workflow.reviewRevision, expectedWorkflowVersion: workflow.workflowVersion }, workflowReviewSchema);
      } else {
        await saveBoard(design, { expectedRevision, status: 'needs_rework', note: newerNote });
      }
      await expect(panel.getByText('Source updated during review', { exact: true })).toBeVisible();
      await open();
      await expect(note).not.toBeEditable();
      const response = page.waitForResponse(approvalRoute);
      await retry.click();
      const conflict = await response;
      expect(conflict.status()).toBe(409);
      expect(conflict.request().postDataJSON()).toEqual(failed.request().postDataJSON());
      expect(await conflict.json()).toMatchObject({ error: {
        code: 'review_conflict', details: { supersededApprovalOperationId: original.operationId },
      } });
      await expect(form.getByRole('alert')).toContainText('Эта заметка не была отправлена');
      await form.getByRole('button', { name: 'Открыть актуальную ревизию' }).click();
      await expect(note).toBeEditable();
      await expect(note).toHaveValue(newerNote);
      await note.fill('Fresh editable revision after the first write was rejected');
      await chooseMode(form, 'Только на переделку');
      await form.getByRole('button', { name: 'Сохранить', exact: true }).click();
      await expect(form).toBeHidden();
      expect((await savedRevision(design))?.note).toBe('Fresh editable revision after the first write was rejected');
      expect(await boardDiscussions(design)).toHaveLength(0);
      expect(await requireT3(design).sends()).toHaveLength(0);
    });
  }

  test('keeps Retry when a source edit only changes the embedded approval', async ({ design, page }) => {
    const path = 'canvases/landing/pages/main/artboards/desktop/artboard.json';
    const writeEmbeddedApproval = async (note: string, operationId: string, expectedRevision: string) => {
      const file = await design.workspace.readFile(design.workingCopyId, path);
      const artboard = artboardSchema.parse(JSON.parse(file.content));
      const content = JSON.stringify({ ...artboard, approval: { status: 'needs_rework', note, updatedAt: '2026-01-20T01:00:00.000Z' } });
      return design.client.operation('design_apply_changes', { workingCopyId: design.workingCopyId, operationId,
        expectedRevision, changeScope: { kind: 'project' }, changes: [{ path, content, expectedHash: file.hash }] }, applySchema);
    };
    const before = await writeEmbeddedApproval('Original embedded approval', 'seed-embedded-note', design.contentRevision);
    const { form, open } = await openReview(page, design);
    await open();
    await chooseRevisionAgent(form);
    const note = form.getByRole('textbox');
    await expect(note).toHaveValue('Original embedded approval');
    await note.fill('Interrupted after opening the embedded approval');
    await page.route(approvalRoute, route => route.fulfill(failedWrite), { times: 1 });
    await form.getByRole('button', { name: 'Отправить', exact: true }).click();
    const retry = form.getByRole('button', { name: 'Повторить', exact: true });
    await expect(retry).toBeEnabled();
    const changed = await writeEmbeddedApproval('Temporary embedded approval', 'change-embedded-note', before.contentRevision);
    const response = page.waitForResponse(approvalRoute);
    await retry.click();
    const conflict = await response;
    expect(conflict.status()).toBe(409);
    const rejection = await conflict.json();
    expect(rejection).toMatchObject({ error: { code: 'source_conflict', details: { currentRevision: changed.contentRevision } } });
    expect(rejection).not.toHaveProperty('error.details.supersededApprovalOperationId');
    await expect(retry).toBeEnabled();
    await expect(form.getByRole('button', { name: 'Открыть актуальную ревизию' })).toHaveCount(0);
    await expect(note).toHaveValue('Interrupted after opening the embedded approval');
  });

  test('replays a lost successful approval after a source edit and delivers the saved revision', async ({ design, page }) => {
    const { form, panel, open } = await openReview(page, design);
    await open();
    await chooseRevisionAgent(form);
    const text = 'Review the source revision saved before the edit';
    await form.getByRole('textbox').fill(text);
    let original: unknown;
    await page.route(approvalRoute, async route => {
      original = route.request().postDataJSON();
      expect((await route.fetch()).status()).toBe(200);
      await route.fulfill(failedWrite);
    }, { times: 1 });
    await form.getByRole('button', { name: 'Отправить', exact: true }).click();
    const retry = form.getByRole('button', { name: 'Повторить', exact: true });
    await expect(retry).toBeEnabled();
    expect((await savedRevision(design))?.note).toBe(text);
    await editSource(design);
    await expect(panel.getByText('Source updated during review', { exact: true })).toBeVisible();
    const response = page.waitForResponse(approvalRoute);
    await retry.click();
    const replayed = await response;
    expect(replayed.status()).toBe(200);
    expect(replayed.request().postDataJSON()).toEqual(original);
    await expect(form).toBeHidden();
    await expect(panel.locator('.comment-delivery-status')).toHaveAttribute('data-delivery-status', 'accepted');
    const discussions = await design.client.operation('design_list_comments', { workingCopyId: design.workingCopyId },
      z.object({ threads: z.array(z.object({ thread: threadSchema })) }));
    expect(discussions.threads.map(item => item.thread)).toMatchObject([{
      target: { artboardId: desktopBoard }, observed: { contentRevision: design.contentRevision }, messages: [{ body: text }],
    }]);
    expect((await requireT3(design).sends()).map(send => send.id)).toEqual([alpha]);
  });

  test('keeps Retry after a source edit when the local receipt window cannot prove absence', async ({ design, page }) => {
    const { form, open } = await openReview(page, design);
    await open();
    await chooseRevisionAgent(form);
    const note = form.getByRole('textbox');
    await note.fill('Older attempt with an uncertain outcome');
    await page.route(approvalRoute, route => route.fulfill(failedWrite), { times: 1 });
    await form.getByRole('button', { name: 'Отправить', exact: true }).click();
    const retry = form.getByRole('button', { name: 'Повторить', exact: true });
    await expect(retry).toBeEnabled();
    await fillApprovalReceiptWindow(design.projectRoot);
    const expectedRevision = await editSource(design);
    await saveBoard(design, { expectedRevision, status: 'needs_rework', note: 'A newer note outside the receipt window' });
    const response = page.waitForResponse(approvalRoute);
    await retry.click();
    const rejected = await response;
    expect(rejected.status()).toBe(409);
    const error = await rejected.json();
    expect(error).toMatchObject({ error: { code: 'source_conflict' } });
    expect(error).not.toHaveProperty('error.details.supersededApprovalOperationId');
    await expect(retry).toBeEnabled();
    await expect(note).not.toBeEditable();
    await expect(form.getByRole('button', { name: 'Открыть актуальную ревизию' })).toHaveCount(0);
    expect(await boardDiscussions(design)).toHaveLength(0);
  });

  for (const entry of ['Review', 'Заметка…', 'На переделку'] as const) {
    test(`preserves a new draft from ${entry} when the previous delivery is confirmed late`, async ({ design, page }) => {
      await saveBoard(design, { status: 'pending_approval' }, otherBoard);
      await saveBoard(design, { status: 'pending_approval' });
      const { form, panel, open } = await openReview(page, design);
      let releaseDeliveryRead = () => {};
      const deliveryRead = new Promise<void>(resolve => { releaseDeliveryRead = resolve; });
      await page.route('**/dispatches', async route => {
        await deliveryRead;
        await route.continue();
      });
      try {
        await open();
        await chooseRevisionAgent(form);
        const note = form.getByRole('textbox');
        await note.fill('Send this first revision to the agent');
        await form.getByRole('button', { name: 'Отправить', exact: true }).click();
        await expect(form).toBeHidden();
        await expect(panel.getByTestId('approvals-queue-position')).toHaveText('– / 1');
        const selected = page.locator(`article[data-artboard-id="${desktopBoard}"]`);
        const menu = page.getByRole('dialog', { name: 'Статус одобрения макета' });
        if (entry === 'Review') await open();
        else {
          await selected.locator('.artboard-approval-chip').press('Enter');
          await menu.getByRole('button', { name: entry, exact: true }).click();
        }
        const draft = entry === 'Review' ? note : menu.getByRole('textbox', { name: 'Заметка к статусу' });
        await draft.fill('A different draft typed after the first send');
        releaseDeliveryRead();
        await expect(panel.locator('.comment-delivery-status')).toHaveAttribute('data-delivery-status', 'accepted');
        await expect(draft).toHaveValue('A different draft typed after the first send');
        await expect(draft).toBeEditable();
        await expect(selected).toHaveClass(/\bactive\b/);
        await draft.press('Escape');
        await expect(entry === 'Review' ? form : menu).toBeHidden();
        await expect(panel.locator('.comment-delivery-status')).toHaveAttribute('data-delivery-status', 'accepted');
        await expect(selected).toHaveClass(/\bactive\b/);
        expect(await requireT3(design).sends()).toHaveLength(1);
      } finally { releaseDeliveryRead(); }
    });
  }

  test('advances the active queue after recovery puts the revision in the pool', async ({ design, page }) => {
    await saveBoard(design, { status: 'pending_approval' }, otherBoard);
    await saveBoard(design, { status: 'pending_approval' });
    const { panel, form, open } = await openReview(page, design);
    await open();
    await chooseMode(form, 'Сохранить в пул');
    await form.getByRole('textbox').fill('Put this in the pool after a transient failure');
    await page.route('**/approval-comment', route => route.fulfill(failedWrite), { times: 1 });
    await form.getByRole('button', { name: 'В пул', exact: true }).click();
    const retry = form.getByRole('button', { name: 'Повторить', exact: true });
    await expect(retry).toBeEnabled();
    await expect(page.locator(`article[data-artboard-id="${desktopBoard}"]`)).toHaveClass(/\bactive\b/);
    await retry.click();
    await expect(form).toBeHidden();
    await expect(page.locator('.comment-pool-segment > button')).toHaveText('1');
    await expect(page.locator(`article[data-artboard-id="${otherBoard}"]`)).toHaveClass(/\bactive\b/);
    await expect(panel.getByTestId('approvals-queue-position')).toHaveText('1 / 1');
  });

  for (const [theme, locale] of [['dark', 'ru'], ['light', 'en']] as const) {
    test(`reopens the locked draft with its photos and keeps a usable recovery body in ${locale}/${theme}`, async ({ design, page }) => {
      const { form, panel, open } = await openReview(page, design, theme, locale);
      await open();
      const picker = page.getByTestId('agent-target-picker');
      await form.getByRole('button', { name: /^(Выбрать тред|Choose thread)$/ }).click();
      await t3Target(picker, alpha).click();
      const text = 'Restore this exact note after reopening.\n'.repeat(30).trim();
      await form.getByRole('textbox').fill(text);
      await form.locator('input[type=file]').setInputFiles(await Promise.all(Array.from({ length: 6 }, (_, index) => photo(index))));
      await expect(form.getByTestId('review-attachment-drafts').locator('img')).toHaveCount(6);
      await page.route(approvalRoute, route => route.fulfill(failedWrite), { times: 1 });
      await form.getByRole('button', { name: /^(Отправить|Send)$/ }).click();
      await expect(form.getByRole('button', { name: /^(Повторить|Retry)$/ })).toBeEnabled();
      expect((await savedRevision(design))?.note).toBeUndefined();
      await form.getByRole('button', { name: /^(Закрыть форму переделки|Close revision composer)$/ }).click();
      await open();
      await expect(form.getByRole('textbox')).toHaveValue(text);
      await expect(form.getByRole('textbox')).not.toBeEditable();
      await expect(form.getByTestId('review-attachment-drafts').locator('img')).toHaveCount(6);
      await page.setViewportSize({ width: 390, height: 480 });
      const body = form.locator('.approval-revision-body');
      await expect(body.getByRole('alert')).toContainText(alpha);
      await expect.poll(() => body.evaluate(element => element.clientHeight > 0 && element.scrollHeight > element.clientHeight)).toBe(true);
      expect((await panel.locator('.approvals-scroll').boundingBox())?.height).toBeGreaterThan(0);
      const row = await form.locator('.approval-recovery-actions').boundingBox();
      expect(row && row.y >= 0 && row.y + row.height <= 480).toBe(true);
      await expect(form.getByRole('button', { name: /^(Повторить|Retry)$/ })).toBeEnabled();
    });
  }
});
