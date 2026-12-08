import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { expect, test } from './fixture.js';

const mutationPath = '**/api/operations/design_mutate_topology';
const topologyPath = '**/api/operations/design_get_context';
const resultSchema = z.object({ contentRevision: z.string() });

for (const failure of ['server-error', 'disconnect', 'lost-response', 'stalled-write', 'stalled-refresh'] as const) {
  test(`empty page deletion recovers after ${failure}`, async ({ design, page }) => {
    const createPage = (name: string, expectedRevision: string) =>
      design.client.operation('design_mutate_topology', {
        workingCopyId: design.workingCopyId, operationId: randomUUID(), expectedRevision,
        kind: 'create', entity: 'page', parentId: 'canvas-landing', value: { name },
      }, resultSchema);
    const created = await createPage('Temporary page', design.contentRevision);
    await createPage('Next page', created.contentRevision);
    await page.addInitScript(() => {
      localStorage.setItem('helpra.ui.language', 'ru');
    });
    await page.goto(`${design.controlOrigin}/?${new URLSearchParams({
      workingCopyId: design.workingCopyId, artboardId: 'artboard-landing-desktop',
    })}`);
    await page.getByTestId('canvas-breadcrumb').locator('.canvas-breadcrumb-trigger').click();
    const nav = page.getByTestId('canvas-nav-panel');
    const actions = nav.getByRole('button', { name: 'Действия со страницей Temporary page', exact: true });
    const addPage = nav.getByRole('button', { name: 'Новая страница', exact: true });
    const menu = nav.getByRole('menu');
    const remove = menu.getByRole('menuitem', { name: 'Удалить', exact: true });
    const feedback = page.getByRole('alert').and(page.locator('.page-mutation-error'));
    await nav.getByRole('button', { name: 'Temporary page', exact: true }).click();
    await actions.click();
    await expect(remove).toBeEnabled();
    const intercepted = page.waitForRequest(failure === 'stalled-refresh' ? topologyPath : mutationPath);
    if (failure === 'stalled-refresh') {
      // The write still reaches the real server. Only the subsequent scene read hangs.
      await page.route(topologyPath, () => {});
    } else {
      await page.route(mutationPath, async route => {
        if (failure === 'lost-response') {
          const committed = await route.fetch();
          expect(committed.status()).toBe(200);
        }
        if (failure === 'disconnect' || failure === 'lost-response') await route.abort('connectionreset');
        if (failure === 'server-error') {
          await route.fulfill({ status: 503, json: {
            ok: false, error: { code: 'service_unavailable', message: 'Сервис временно недоступен.' },
          } });
        }
      });
    }
    const saved = failure === 'stalled-refresh' ? page.waitForResponse(mutationPath) : undefined;
    await remove.click();
    await intercepted;
    await expect(menu).toBeHidden();
    if (saved) expect((await saved).status()).toBe(200);
    if (failure === 'stalled-write') {
      await actions.click();
      await expect(remove).toBeDisabled();
      await expect(addPage).toBeDisabled();
      await page.keyboard.press('Escape');
    }
    const message = {
      'server-error': 'Сервис временно недоступен',
      disconnect: 'Нет связи с сервисом',
      'lost-response': 'Нет связи с сервисом',
      'stalled-write': 'вовремя',
      'stalled-refresh': 'Изменение сохранено. Не удалось обновить проект.',
    }[failure];
    await expect(feedback).toContainText(message, { timeout: failure.startsWith('stalled') ? 26_000 : 3_000 });
    await expect(addPage).toBeEnabled();
    if (failure === 'stalled-refresh') {
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      await feedback.getByRole('button', { name: 'Обновить проект', exact: true }).click();
      await expect(actions).toHaveCount(0, { timeout: 20_000 });
      return;
    }
    if (failure === 'lost-response') {
      await expect(actions).toHaveCount(0);
      return;
    }
    await actions.click();
    await expect(menu.getByRole('menuitem', { name: 'Поднять выше', exact: true })).toBeEnabled();
    await expect(menu.getByRole('menuitem', { name: 'Опустить ниже', exact: true })).toBeEnabled();
    await expect(remove).toBeEnabled();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    const retry = page.waitForResponse(mutationPath);
    await remove.click();
    expect((await retry).status()).toBe(200);
    await expect(actions).toHaveCount(0);
    await expect(addPage).toBeEnabled();
  });
}
