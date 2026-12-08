import { expect, test as base, type Browser, type Locator, type Page } from '@playwright/test';
import { signIn } from '../fixtures/external-account-browser.js';
import { externalEditorFixture, fixtureEmail, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { externalGitCanvasFixture, gitCanvasId, gitCanvasProjectName } from '../fixtures/external-git-canvas.js';
import { admin } from '../fixtures/external-network.js';
import { reviewAction } from '../fixtures/review-menu.js';

const removedCanvas = 'canvas-admin';
const remainingCanvas = 'canvas-landing';
const openCanvasList = (page: Page, project: string) =>
  page.getByRole('button', { name: `Project canvas list: ${project}`, exact: true }).click();
const canvasRow = (page: Page, workingCopyId: string, canvasId: string) =>
  page.locator(`[data-home-canvas-id="${canvasId}"][data-working-copy-id="${workingCopyId}"]`);
const inlineDelete = (row: Locator) => row.getByRole('button', { name: /^Delete canvas from project\?/ });
const openCanvas = (row: Locator) => row.getByRole('button', { name: /Open canvas/ });
const catalogRoute = '**/api/editor-catalog';

const test = base.extend<{ editor: { fx: ExternalEditorFixture; browser: Browser } }>({
  editor: async ({}, use) => {
    const fx = await externalEditorFixture({ tls: true });
    try {
      const browser = await fx.launchBrowser();
      try { await use({ fx, browser }); }
      finally { await browser.close(); }
    } finally { await fx.close(); }
  },
});

for (const state of ['synced', 'conflict'] as const) {
  base(`Home deletes a canvas from an imported Git project in ${state}`, async () => {
    const { fx, project, headers, close } = await externalGitCanvasFixture(state, true);
    try {
      const language = state === 'conflict' ? 'ru' : 'en';
      const browser = await fx.launchBrowser();
      try {
        const page = await browser.newPage({ locale: language === 'ru' ? 'ru-RU' : 'en-US' });
        await signIn(page, fx.controlOrigin, fixtureEmail('admin'), admin.password, language);
        const canvasList = language === 'ru' ? 'Список холстов проекта' : 'Project canvas list';
        await page.getByRole('button', { name: `${canvasList}: ${gitCanvasProjectName}`, exact: true }).click();
        const row = canvasRow(page, project.workingCopyId, gitCanvasId);
        const title = language === 'ru' ? 'Удалить холст из проекта?' : 'Delete canvas from project?';
        await row.getByRole('button', { name: title }).click();
        const dialog = page.getByRole('dialog', { name: title });
        const deletion = page.waitForResponse('**/api/operations/design_mutate_topology');
        await dialog.getByRole('button', { name: language === 'ru' ? 'Подтвердить' : 'Confirm', exact: true }).click();
        const response = await deletion;
        expect(response.status(), await response.text()).toBe(200);
        await expect(dialog).toHaveCount(0);
        await expect(row).toHaveCount(0);
        await expect(page.getByText(/Сервис временно недоступен|The service is temporarily unavailable/)).toHaveCount(0);
        const trash = await fx.success('design_list_trash', { workingCopyId: project.workingCopyId, entityKind: 'canvas' }, headers);
        expect(trash.items).toMatchObject([{ entityId: gitCanvasId }]);
      } finally { await browser.close(); }
    } finally { await close(); }
  });
}

async function openReview(page: Page) {
  await page.getByRole('button', { name: 'Review', exact: true }).click();
  return page.getByRole('complementary', { name: 'Artboard review' });
}

async function expectDeleteFocus(page: Page, row: Locator) {
  const button = inlineDelete(row);
  await expect(button).toHaveCSS('border-top-width', '0px');
  await expect(button).toHaveCSS('box-shadow', 'none');
  await openCanvas(row).focus();
  await page.keyboard.press('Tab');
  await expect(button).toBeFocused();
  const ringColor = await button.evaluate(element => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--focus-ring)';
    element.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  await expect(button).toHaveCSS('box-shadow', `${ringColor} 0px 0px 0px 1px`);
}

for (const role of ['admin', 'designer'] as const) {
  test(`${role} deletes from Home and restores a canvas from Review Trash`, async ({ editor: { fx, browser } }) => {
    const { headers } = await fx.session(role);
    await fx.success('design_mutate_topology', { workingCopyId: fx.a.workingCopyId, expectedRevision: fx.a.contentRevision,
      operationId: 'prepare-two-visible-canvases', kind: 'delete', entity: 'canvas', id: 'canvas-app' }, headers);
    const page = await browser.newPage({ locale: 'en-US' });
    // Keep the Home catalog inside its cache TTL throughout the in-app round trip.
    await page.clock.setFixedTime(new Date());
    await signIn(page, fx.controlOrigin, fixtureEmail(role), admin.password);
    const documentStart = await page.evaluate(() => performance.timeOrigin);
    if (role === 'designer') {
      // The same session has the Developer role in Beta.
      await openCanvasList(page, 'project-beta');
      const beta = canvasRow(page, fx.b.workingCopyId, removedCanvas);
      await expect(beta).toBeVisible();
      await expect(inlineDelete(beta)).toHaveCount(0);
    }
    await openCanvasList(page, 'project-alpha');
    const row = canvasRow(page, fx.a.workingCopyId, removedCanvas);
    await expect(inlineDelete(row)).toBeVisible();
    if (role === 'admin') await expectDeleteFocus(page, row);
    await openCanvas(row).click({ button: 'right' });
    const menuDelete = page.getByRole('menuitem', { name: 'Delete', exact: true });
    await expect(menuDelete).toBeVisible();
    if (role === 'designer') await menuDelete.click();
    else {
      await page.keyboard.press('Escape');
      await inlineDelete(row).click();
    }

    const dialog = page.getByRole('dialog', { name: 'Delete canvas from project?' });
    await expect(dialog).toContainText('Administration');
    const deletion = page.waitForResponse('**/api/operations/design_mutate_topology');
    await dialog.getByRole('button', { name: 'Confirm', exact: true }).click();
    expect((await deletion).status()).toBe(200);
    await expect(dialog).toHaveCount(0);
    await expect(row).toHaveCount(0);
    const last = canvasRow(page, fx.a.workingCopyId, remainingCanvas);
    await expect(last).toBeVisible();
    await expect(inlineDelete(last)).toHaveCount(0);
    await openCanvas(last).click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible();
    await expect(menuDelete).toHaveCount(0);

    await page.keyboard.press('Escape');
    await openCanvas(last).click();
    const panel = await openReview(page);
    await reviewAction(panel, 'Trash');
    const entry = panel.getByRole('region', { name: 'Trash', exact: true }).locator(`[data-trash-entity="${removedCanvas}"]`);
    await expect(entry).toContainText('Administration');
    let releaseCatalog = () => {};
    const catalogGate = new Promise<void>(resolve => { releaseCatalog = resolve; });
    await page.route(catalogRoute, async route => { await catalogGate; await route.continue(); });
    try {
      const refreshing = page.waitForRequest(catalogRoute);
      const restoration = page.waitForResponse('**/api/operations/design_restore_entity');
      await entry.getByRole('button', { name: 'Restore', exact: true }).click();
      expect((await restoration).status()).toBe(200);
      await refreshing;
      await expect(entry).toHaveCount(0);

      await page.locator('.project-menu-toggle').click();
      await page.locator('.project-menu').getByRole('button', { name: 'All projects', exact: true }).click();
      await expect(page).toHaveURL(`${fx.controlOrigin}/`);
      await expect(page.locator('main[data-editor-route-focus="loading"]')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Project canvas list: project-alpha' })).toHaveCount(0);
    } finally { releaseCatalog(); }
    await openCanvasList(page, 'project-alpha');
    await expect(row).toBeVisible();
    await expect(inlineDelete(row)).toBeVisible();
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStart);
  });
}

test('Home labels a cached catalog when refresh fails and Retry replaces it in place', async ({ editor: { fx, browser } }) => {
  const page = await browser.newPage({ locale: 'en-US' });
  await signIn(page, fx.controlOrigin, fixtureEmail('admin'), admin.password);
  await openCanvasList(page, 'project-alpha');
  const row = canvasRow(page, fx.a.workingCopyId, removedCanvas);
  await inlineDelete(row).click();
  await page.route(catalogRoute, route => route.fulfill({ status: 503,
    json: { ok: false, error: { code: 'service_unavailable', message: 'Catalog unavailable' } } }));
  const deletion = page.waitForResponse('**/api/operations/design_mutate_topology');
  await page.getByRole('dialog', { name: 'Delete canvas from project?' }).getByRole('button', { name: 'Confirm', exact: true }).click();
  expect((await deletion).status()).toBe(200);
  const notice = page.getByRole('alert').filter({ hasText: 'Could not refresh projects. Showing the last loaded list.' });
  await expect(notice).toBeVisible();
  await expect(notice).toHaveCSS('border-top-width', '0px');
  await expect(row).toBeVisible();
  await page.unroute(catalogRoute);
  await notice.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(row).toHaveCount(0);
  await expect(notice).toHaveCount(0);
});

for (const role of ['client', 'developer'] as const) {
  test(`${role} has no canvas delete or Trash restore controls and HTTP denies both`, async ({ editor: { fx, browser } }) => {
    const page = await browser.newPage({ locale: 'en-US' });
    await signIn(page, fx.controlOrigin, fixtureEmail(role), admin.password);
    await openCanvasList(page, 'project-alpha');
    const row = canvasRow(page, fx.a.workingCopyId, removedCanvas);
    const remaining = canvasRow(page, fx.a.workingCopyId, remainingCanvas);
    await expect(remaining).toBeVisible();
    await expect(row).toBeVisible();
    await expect(inlineDelete(row)).toHaveCount(0);
    await openCanvas(row).click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Delete', exact: true })).toHaveCount(0);

    const { headers } = await fx.session(role);
    const { headers: designer } = await fx.session('designer');
    const copy = { workingCopyId: fx.a.workingCopyId };
    const expectedRevision = fx.a.contentRevision;
    const remove = { ...copy, expectedRevision, operationId: 'external-delete-canvas', kind: 'delete', entity: 'canvas', id: removedCanvas };
    expect((await fx.op('design_mutate_topology', remove, headers)).status).toBe(403);
    await fx.success('design_mutate_topology', remove, designer);
    const trash = await fx.success('design_list_trash', { ...copy, entityKind: 'canvas' }, designer);
    const [entry] = trash.items;
    if (entry?.entityId !== removedCanvas) throw new Error('Expected the removed canvas in Trash');

    await page.keyboard.press('Escape');
    await openCanvas(remaining).click();
    const panel = await openReview(page);
    await panel.getByRole('button', { name: 'Review actions', exact: true }).click();
    const menu = page.getByRole('menu', { name: 'Review actions', exact: true });
    await expect(menu).toBeVisible();
    await expect(menu.getByText('Trash', { exact: true })).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Restore', exact: true })).toHaveCount(0);
    expect((await fx.op('design_list_trash', copy, headers)).status).toBe(403);
    expect((await fx.op('design_restore_entity', { ...copy, trashId: entry.trashId, operationId: 'external-restore-canvas',
      expectedRevision, expectedVisibilityVersion: trash.visibilityVersion, expectedVersion: entry.version }, headers)).status).toBe(403);
    expect(await fx.success('design_list_trash', { ...copy, entityKind: 'canvas' }, designer)).toEqual(trash);
  });
}
