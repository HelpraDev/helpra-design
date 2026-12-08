import { commentDeliveryModeKey } from '../../src/ui/commentDeliveryPreference.js';
import { maxCommentPoolItems } from '../../src/contracts/comment-pool.js';
import { commentPoolKey } from '../../src/ui/commentPoolState.js';
import { canvasUrl, openComment, saveComment, selectCommentDelivery } from './agent-delivery-steps.js';
import { installHost } from './comment-pool-host.js';
import { expect, test } from './fixture.js';

for (const theme of ['dark', 'light'] as const) {
  for (const language of ['ru', 'en'] as const) {
    test(`shares and restores the last delivery choice in ${theme} ${language}`, async ({ design, page }) => {
      const ru = language === 'ru';
      const send = ru ? 'Отправить' : 'Send';
      const pool = ru ? 'В пул' : 'Add to pool';
      const readPreference = () => page.evaluate(key => localStorage.getItem(key), commentDeliveryModeKey);
      await installHost(page, theme, language, async () => ({ delivered: true }));
      await page.goto(canvasUrl(design));
      expect(await readPreference()).toBeNull();
      if (theme === 'light') {
        await page.evaluate(key => localStorage.setItem(key, 'invalid'), commentDeliveryModeKey);
        await page.reload();
      }

      const draft = await openComment(page);
      await draft.getByRole('textbox').fill('Default delivery');
      await expect(draft.getByRole('button', { name: send, exact: true })).toBeEnabled();
      await expect(draft.getByRole('button', { name: pool, exact: true })).toHaveCount(0);
      const threadId = await saveComment(page, draft, 'Default delivery', 'send');
      const thread = page.locator('.canvas-thread-popup');
      const actions = thread.locator('footer .comment-delivery-actions');
      const reply = thread.getByRole('textbox');
      await reply.fill('Reply draft');
      await expect(actions.getByRole('button', { name: send, exact: true })).toBeEnabled();
      await expect(actions.getByRole('button', { name: pool, exact: true })).toHaveCount(0);

      await selectCommentDelivery(page, actions, pool);
      expect(await readPreference()).toBe('pool');
      await reply.clear();
      const nextDraft = await openComment(page, 'Explore the product');
      await nextDraft.getByRole('textbox').fill('Second draft');
      await expect(nextDraft.getByRole('button', { name: pool, exact: true })).toBeEnabled();

      await page.goto(canvasUrl(design) + '&threadId=' + threadId);
      await page.reload();
      await reply.fill('Reply after reload');
      await expect(actions.getByRole('button', { name: pool, exact: true })).toBeEnabled();
      await reply.clear();
      const lastDraft = await openComment(page, 'Explore the product');
      await lastDraft.getByRole('textbox').fill('Switch back to immediate delivery');
      await selectCommentDelivery(page, lastDraft, send);
      expect(await readPreference()).toBe('send');
      await page.goto(canvasUrl(design) + '&threadId=' + threadId);
      await page.reload();
      await reply.fill('Immediate reply after reload');
      await expect(actions.getByRole('button', { name: send, exact: true })).toBeEnabled();
    });
  }
}

test('a full pool falls back to Save without changing the remembered pool preference', async ({ design, page }) => {
  let delivered = 0;
  await installHost(page, 'light', 'en', async () => { delivered++; return { delivered: true }; });
  await page.goto(canvasUrl(design));
  const form = await openComment(page);
  await form.getByRole('textbox').fill('Keep my pool preference');
  await selectCommentDelivery(page, form, 'Add to pool');
  const add = form.getByRole('button', { name: 'Add to pool', exact: true });
  await expect(add).toBeEnabled();

  let release = () => {};
  const unavailableThreads = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/operations/design_list_comments', async route => {
    if (!route.request().postDataJSON()?.threadId?.startsWith('full-pool-')) return route.continue();
    await unavailableThreads;
    await route.abort().catch(() => undefined);
  });
  const key = commentPoolKey(undefined, design.workingCopyId, 'canvas-landing');
  async function updatePool(ids: string[]) {
    await page.evaluate(({ key, ids }) => {
      const newValue = JSON.stringify({ ids });
      localStorage.setItem(key, newValue);
      dispatchEvent(new StorageEvent('storage', { key, newValue, storageArea: localStorage }));
    }, { key, ids });
  }
  try {
    await updatePool(Array.from({ length: maxCommentPoolItems }, (_, index) => 'full-pool-' + index));
    await expect(form.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
    await expect(add).toHaveCount(0);
    expect(await page.evaluate(key => localStorage.getItem(key), commentDeliveryModeKey)).toBe('pool');

    await updatePool([]);
    await expect(add).toBeEnabled();
    expect(await page.evaluate(key => localStorage.getItem(key), commentDeliveryModeKey)).toBe('pool');
    expect(delivered).toBe(0);
  } finally { release(); }
});
