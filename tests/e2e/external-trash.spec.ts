import { reviewAction } from '../fixtures/review-menu.js';
import { expect, test, type Browser } from '@playwright/test';
import { signIn, verifyAccountUi } from '../fixtures/external-account-browser.js';
import { externalEditorFixture, fixtureEmail, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';

let fx: ExternalEditorFixture;
let browser: Browser;
test.beforeAll(async () => {
  fx = await externalEditorFixture({ tls: true });
  browser = await fx.launchBrowser();
});
test.afterAll(async () => { await browser?.close(); await fx?.close(); });

test('restoring a visible artboard immediately loads its live preview using a fresh grant', async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  try {
    const workingCopyId = fx.a.workingCopyId;
    const artboardId = 'artboard-landing-desktop';
    await signIn(page, fx.controlOrigin, fixtureEmail('designer'), admin.password);
    await page.goto(`${fx.controlOrigin}/?workingCopyId=${workingCopyId}&artboardId=${artboardId}`);
    const desktop = page.locator(`article[data-artboard-id="${artboardId}"]`);
    const iframe = desktop.locator('iframe');
    const heading = desktop.frameLocator('iframe').getByRole('heading', { name: 'Good work starts with a clear space.' });
    await expect(desktop).toHaveClass(/\bactive\b/);
    await expect(heading).toBeVisible();
    const cachedGrant = await iframe.getAttribute('src');
    if (!cachedGrant) throw new Error('The original preview URL is missing.');
    const timeOrigin = await page.evaluate(() => performance.timeOrigin);
    const missing: string[] = [];
    page.on('response', response => {
      const url = new URL(response.url());
      if (response.status() === 404 && [fx.controlOrigin, fx.previewOrigin].includes(url.origin)) missing.push(url.pathname);
    });

    const previous = await page.locator('.app-shell.canvas-view').elementHandle();
    const visibilityRefresh = page.waitForResponse('**/api/operations/design_get_context');
    const deletion = page.waitForResponse('**/api/operations/design_delete_artboard');
    await page.keyboard.press('Delete');
    expect((await deletion).ok()).toBe(true);
    await expect(desktop).toHaveCount(0);
    expect((await visibilityRefresh).ok()).toBe(true);
    await expect.poll(() => previous?.evaluate(node => node.isConnected)).toBe(false);
    await expect(page.locator('.app-shell.canvas-view')).toBeVisible();
    await page.getByRole('button', { name: 'Review', exact: true }).click();
    const panel = page.getByRole('complementary', { name: 'Artboard review' });
    await reviewAction(panel, 'Trash');
    const entry = panel.locator(`[data-trash-entity="${artboardId}"]`);
    const restoration = page.waitForResponse('**/api/operations/design_restore_entity');
    await entry.getByRole('button', { name: 'Restore', exact: true }).click();
    expect((await restoration).ok()).toBe(true);
    await expect(entry).toHaveCount(0);
    await expect(desktop).toHaveCount(1);
    await expect.poll(async () => {
      const url = await iframe.getAttribute('src');
      return Boolean(url && url !== cachedGrant);
    }, { message: 'The restored artboard uses a fresh preview URL' }).toBe(true);
    await expect(heading).toBeVisible();
    expect(missing).toEqual([]);
    const sameDocument = await page.evaluate(() => performance.timeOrigin) === timeOrigin;
    expect(sameDocument).toBe(true);
  } finally { await context.close(); }
});

test('restores deleted artboards, pages and canvases in place and retains discussions', async ({}, info) => {
  const context = await browser.newContext({ colorScheme: 'dark', locale: 'ru-RU', viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  try {
    const { headers } = await fx.session('designer');
    const workingCopyId = fx.a.workingCopyId;
    const copy = { workingCopyId };
    const artboardId = 'artboard-landing-desktop';
    const pageId = 'page-landing';
    const started = await fx.success('design_mutate_topology', { ...copy, operationId: 'ui-trash-add-page',
      expectedRevision: fx.a.contentRevision, kind: 'create', entity: 'page', parentId: 'canvas-landing', value: { name: 'Соседняя страница' },
    }, headers);
    const expectedRevision = started.contentRevision;
    const frame = await fx.success('design_render', { ...copy, artboardId }, headers);
    const thread = await fx.success('design_create_comment', { ...copy, body: 'Сохранить обсуждение после восстановления',
      target: { kind: 'node', projectId: fx.a.projectId, artboardId, nodeId: 'landing-cta' },
      observed: { renderId: frame.renderId, contentRevision: frame.contentRevision, theme: frame.theme, scenario: frame.scenario,
        viewport: frame.viewport, scroll: { x: 0, y: 0 } },
    }, headers);
    await signIn(page, fx.controlOrigin, fixtureEmail('designer'), admin.password, 'ru');
    await page.goto(`${fx.controlOrigin}/?workingCopyId=${workingCopyId}&artboardId=${artboardId}`);
    const desktop = page.locator(`article[data-artboard-id="${artboardId}"]`);
    await expect(desktop).toHaveClass(/\bactive\b/);
    await expect(desktop.locator('iframe')).toBeVisible();
    const oldCanvas = await page.locator('.app-shell.canvas-view').elementHandle();
    const remove = page.waitForResponse('**/api/operations/design_delete_artboard');
    await page.keyboard.press('Delete');
    expect((await remove).ok()).toBe(true);
    await expect(desktop).toHaveCount(0);
    expect((await fx.success('design_list_comments', { ...copy, waitForOriginals: false }, headers)).threads).toHaveLength(0);

    // The editor reconnects with the updated visibility version after deletion.
    await expect.poll(() => oldCanvas.evaluate(node => node.isConnected)).toBe(false);
    await page.getByRole('button', { name: 'На одобрение', exact: true }).click();
    const panel = page.getByRole('complementary', { name: 'Ревью макетов' });
    await reviewAction(panel, 'Статусы проекта', 'ru');
    const settings = page.getByRole('dialog', { name: 'Статусы проекта' });
    for (const group of ['В работе', 'На проверке', 'Нужны правки', 'Одобрено']) {
      await expect(settings.getByRole('region', { name: group, exact: true })).toBeVisible();
    }
    await verifyAccountUi(page, 1440, 'dark');
    await page.screenshot({ path: info.outputPath('project-statuses-dark-ru.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await reviewAction(panel, 'История', 'ru');
    const deletedEvent = panel.locator('[data-event-action="entity_deleted"]').first();
    await expect(deletedEvent).toContainText('landing desktop');
    await expect(deletedEvent).toContainText('designer');
    await reviewAction(panel, 'Корзина', 'ru');
    const trash = panel.getByRole('region', { name: 'Корзина', exact: true });
    const desktopEntry = trash.locator(`[data-trash-entity="${artboardId}"]`);
    await expect(desktopEntry).toContainText('landing desktop');
    await expect(desktopEntry).toContainText('Исходное место: Overview');

    await fx.success('design_mutate_topology', { ...copy, operationId: 'ui-trash-page',
      expectedRevision, kind: 'delete', entity: 'page', id: pageId }, headers);
    const parent = trash.locator(`[data-trash-entity="${pageId}"]`);
    await expect(desktopEntry.getByRole('button', { name: 'Восстановить' })).toBeDisabled();
    await expect(desktopEntry).toContainText('Сначала восстановите родительский объект.');
    const pageRestore = page.waitForResponse('**/api/operations/design_restore_entity');
    await parent.getByRole('button', { name: 'Восстановить' }).click();
    expect((await pageRestore).ok()).toBe(true);
    await expect(parent).toHaveCount(0);
    const desktopRestore = page.waitForResponse('**/api/operations/design_restore_entity');
    await desktopEntry.getByRole('button', { name: 'Восстановить' }).click();
    expect((await desktopRestore).ok()).toBe(true);
    await expect(desktopEntry).toHaveCount(0);
    const discussions = await fx.success('design_list_comments', { ...copy, waitForOriginals: false, threadId: thread.id }, headers);
    expect(discussions.threads[0]?.thread).toMatchObject({ id: thread.id, messages: [{ id: thread.messages[0]?.id, body: 'Сохранить обсуждение после восстановления' }] });

    await fx.success('design_mutate_topology', { ...copy, operationId: 'ui-trash-canvas',
      expectedRevision, kind: 'delete', entity: 'canvas', id: 'canvas-admin' }, headers);
    const canvasEntry = trash.locator('[data-trash-entity="canvas-admin"]');
    await expect(canvasEntry).toContainText('Administration');
    await verifyAccountUi(page, 1440, 'dark');
    await page.screenshot({ path: info.outputPath('workflow-trash-dark-ru.png'), animations: 'disabled' });
    const canvasRestore = page.waitForResponse('**/api/operations/design_restore_entity');
    await canvasEntry.getByRole('button', { name: 'Восстановить' }).click();
    expect((await canvasRestore).ok()).toBe(true);
    await expect(trash.getByText('Корзина пуста.')).toBeVisible();

    const camera = await page.locator('.canvas-space').getAttribute('style');
    await reviewAction(panel, 'История', 'ru');
    const history = panel.getByRole('region', { name: 'История', exact: true });
    const events = await fx.success('design_list_project_events', { ...copy, entityId: artboardId }, headers);
    for (const action of ['entity_deleted', 'entity_restored']) {
      const entry = events.items.find(item => item.action === action);
      if (!entry) throw new Error('Missing lifecycle history.');
      const row = history.locator(`[data-event-id="${entry.eventId}"]`);
      await expect(row).toContainText('landing desktop');
      await expect(row).toContainText('Исходное место: Overview');
      await expect(row).toContainText('designer');
    }
    await expect(page.locator('.canvas-space')).toHaveAttribute('style', camera ?? '');
    await page.screenshot({ path: info.outputPath('workflow-history-dark-ru.png'), animations: 'disabled' });

    await page.goto(`${fx.controlOrigin}/?workingCopyId=${workingCopyId}&artboardId=${artboardId}`);
    await expect(desktop).toHaveClass(/\bactive\b/);
    await expect(desktop.locator('iframe')).toBeVisible();
    const summary = await fx.success('design_get_context', { ...copy, detail: 'topology' }, headers);
    expect(summary.contentRevision).toBe(expectedRevision);
    expect(summary.topology?.artboards.filter(({ value }) => value.pageId === pageId).map(({ value }) => value.id))
      .toEqual(['artboard-landing-desktop', 'artboard-landing-mobile']);
  } finally { await context.close(); }
});
