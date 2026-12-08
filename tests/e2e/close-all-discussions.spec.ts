import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { z } from 'zod';
import { commentQuerySchema, setThreadStatusInputSchema } from '../../src/contracts/review.js';
import { signIn } from '../fixtures/external-account-browser.js';
import { externalEditorFixture, fixtureEmail, type FixtureRole } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { commentsSchema, createComment, threadSchema } from './comments.js';
import { test, expect, type DesignScenario } from './fixture.js';
import { applySchema, contextSchema, validationLimitations, validationSchema } from './schemas.js';
import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';

const landing = 'artboard-landing-desktop';
const statusOperation = '**/api/operations/design_set_comment_status';
const allComments = (page: Page) => page.getByRole('button', { name: 'Все комментарии', exact: true });
const commentTool = (page: Page) => page.getByRole('button', { name: 'Оставить комментарий', exact: true });
const contextMenu = (page: Page) => page.getByTestId('helpra-context-menu');
const closeAll = (page: Page) => contextMenu(page).getByRole('menuitem', { name: /^Закрыть все обсуждения/ });
const panel = (page: Page) => page.getByTestId('discussions-panel');
const row = (page: Page, id: string) => panel(page).locator(`[data-thread-id="${id}"]`);

async function openLanding(page: Page, design: DesignScenario) {
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=${landing}`);
  await expect(page.locator(`article[data-artboard-id="${landing}"]`).frameLocator('iframe')
    .locator('[data-design-id="hero-title"]')).toBeVisible();
}

async function anotherLandingPage(design: DesignScenario): Promise<string> {
  const { workingCopyId } = design;
  const topologySchema = contextSchema.extend({ topology: z.object({
    pages: z.array(z.object({ value: z.object({ id: z.string(), name: z.string() }) })),
    artboards: z.array(z.object({ value: z.object({ id: z.string(), pageId: z.string() }) })),
  }) });
  const readTopology = async () => (await design.client.operation('design_get_context', {
    workingCopyId, detail: 'topology',
  }, topologySchema)).topology;
  const created = await design.client.operation('design_mutate_topology', {
    workingCopyId, expectedRevision: design.contentRevision, operationId: randomUUID(),
    kind: 'create', entity: 'page', parentId: 'canvas-landing', value: { name: 'Secondary page', order: 1 },
  }, applySchema);
  const pageId = (await readTopology()).pages.find(({ value }) => value.name === 'Secondary page')?.value.id;
  if (!pageId) throw new Error('Missing second page');
  const duplicated = await design.client.operation('design_mutate_topology', {
    workingCopyId, expectedRevision: created.contentRevision, operationId: randomUUID(), kind: 'duplicate',
    entity: 'artboard', id: landing, parentId: pageId, value: { name: 'Secondary artboard' },
  }, applySchema);
  design.contentRevision = duplicated.contentRevision;
  const artboardId = (await readTopology()).artboards.find(({ value }) => value.pageId === pageId)?.value.id;
  if (!artboardId) throw new Error('Missing second-page artboard');
  return artboardId;
}

async function threadStatuses(design: DesignScenario) {
  const { threads } = await design.client.operation('design_list_comments', {
    workingCopyId: design.workingCopyId, waitForOriginals: false,
  }, commentsSchema);
  return Object.fromEntries(threads.map(({ thread }) => [thread.id, thread.status]));
}

for (const theme of ['dark', 'light'] as const) {
  test(`discussions context menu stays in the viewport and dismisses in ${theme}`, async ({ design, page }, info) => {
    await page.addInitScript(value => localStorage.setItem('helpra-design-ui-theme', value), theme);
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 640, height: 510 });
    const thread = await createComment(design);
    await openLanding(page, design);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);

    await commentTool(page).click();
    await expect(page.locator(`.comment-pin[data-thread-id="${thread.id}"]`)).toBeVisible();
    await allComments(page).click({ button: 'right' });
    await expect(closeAll(page)).toHaveText('Закрыть все обсуждения (1)');
    await expect(commentTool(page)).toHaveAttribute('aria-pressed', 'true');
    await expect(allComments(page)).toHaveAttribute('aria-expanded', 'false');
    const menu = contextMenu(page);
    await expectCompactPopup(menu, theme, 'lift');
    expect(await menu.evaluate(element => {
      const { top, left, bottom, right } = element.getBoundingClientRect();
      return top >= 8 && left >= 8 && bottom <= innerHeight - 8 && right <= innerWidth - 8;
    })).toBe(true);
    const triggerBottom = await allComments(page).evaluate(element => element.getBoundingClientRect().bottom);
    expect(await menu.evaluate(element => element.getBoundingClientRect().top)).toBeGreaterThan(triggerBottom);
    await info.attach(`discussions-menu-${theme}`, { body: await page.screenshot(), contentType: 'image/png' });

    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(commentTool(page)).toHaveAttribute('aria-pressed', 'true');
    await commentTool(page).click({ button: 'right' });
    await expect(closeAll(page)).toBeEnabled();
    await page.mouse.click(8, 130);
    await expect(menu).toBeHidden();

    await allComments(page).click({ button: 'right' });
    await expect(closeAll(page)).toBeEnabled();
    await page.setViewportSize({ width: 600, height: 500 });
    await expect(menu).toBeHidden();

    await allComments(page).click({ button: 'right' });
    await expect(closeAll(page)).toBeEnabled();
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await expect(menu).toBeHidden();
  });
}

test('closes all unresolved discussions on the selected page, then only this canvas in All pages', async ({ design, page }) => {
  const otherArtboard = await anotherLandingPage(design);
  const open = await createComment(design);
  const addressed = await createComment(design, landing, 'hero-title');
  const resolved = await createComment(design);
  const otherPage = await createComment(design, otherArtboard);
  const otherCanvas = await createComment(design, 'artboard-app-desktop', 'inbox-title');
  const { workingCopyId, contentRevision } = design;
  const validation = await design.agent.operation('design_validate', {
    workingCopyId, contentRevision, scope: addressed.changeScope,
    artboardIds: [landing, 'artboard-app-desktop', 'artboard-admin-desktop'], visual: true,
  }, validationSchema);
  const marked = await design.agent.operation('design_mark_addressed', {
    workingCopyId, threadId: addressed.id, expectedThreadVersion: addressed.threadVersion,
    contentRevision, validationId: validation.id, captureIds: validation.captureIds,
    summary: 'Validated the primary buttons.', limitations: validationLimitations(validation),
  }, threadSchema);
  expect(marked.status).toBe('addressed');
  const alreadyResolved = await design.client.operation('design_set_comment_status', {
    workingCopyId, threadId: resolved.id, expectedThreadVersion: resolved.threadVersion, status: 'resolved',
  }, threadSchema);

  const writes: string[] = [];
  await page.route(statusOperation, route => {
    writes.push(setThreadStatusInputSchema.parse(route.request().postDataJSON()).threadId);
    return route.continue();
  });
  await page.route('**/api/operations/design_list_comments', route => {
    const input = commentQuerySchema.parse(route.request().postDataJSON());
    // Exercise pagination against the real service with one scoped row per response.
    return route.continue(input.pageId ? { postData: { ...input, limit: 1 } } : undefined);
  });

  await openLanding(page, design);
  await allComments(page).click();
  await commentTool(page).click();
  const pin = page.locator(`.comment-pin[data-thread-id="${open.id}"]`);
  await expect(pin).toBeVisible();
  await expect(panel(page).locator('.discussions-head-title .badge')).toHaveText('4');
  await expect(row(page, addressed.id)).toHaveClass(/\baddressed\b/);

  await allComments(page).click({ button: 'right' });
  await expect(closeAll(page)).toHaveText('Закрыть все обсуждения (2)');
  await closeAll(page).click();
  await expect(contextMenu(page)).toBeHidden();
  await expect(page.getByRole('status').filter({ hasText: 'Закрыто 2 обсуждения' })).toBeVisible();
  await expect(pin).toHaveCount(0);
  await panel(page).getByRole('button', { name: 'Закрытые 3', exact: true }).click();
  for (const id of [open.id, addressed.id, resolved.id]) await expect(row(page, id)).toHaveClass(/\bresolved\b/);
  await expect(panel(page).locator('.discussions-head-title .badge')).toHaveText('2');
  expect(writes.toSorted()).toEqual([open.id, addressed.id].toSorted());
  expect(await threadStatuses(design)).toEqual({
    [open.id]: 'resolved', [addressed.id]: 'resolved', [alreadyResolved.id]: 'resolved',
    [otherPage.id]: 'open', [otherCanvas.id]: 'open',
  });

  await allComments(page).click({ button: 'right' });
  await expect(contextMenu(page)).not.toHaveAttribute('aria-busy', 'true');
  await expect(closeAll(page)).toBeDisabled();
  await closeAll(page).click({ force: true });
  await expect(contextMenu(page)).toBeVisible();
  expect(writes).toHaveLength(2);
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Холст и страница', exact: true }).click();
  const navigation = page.getByTestId('canvas-nav-panel');
  await navigation.getByRole('button', { name: 'Холсты', exact: true }).click();
  await navigation.getByRole('button', { name: 'Все страницы', exact: true }).click();
  await page.getByRole('button', { name: 'Холст и страница', exact: true }).click();
  await allComments(page).click({ button: 'right' });
  await expect(closeAll(page)).toHaveText('Закрыть все обсуждения (1)');
  await closeAll(page).click();
  await expect(page.getByRole('status').filter({ hasText: 'Закрыто 1 обсуждение' })).toBeVisible();
  expect(writes.toSorted()).toEqual([open.id, addressed.id, otherPage.id].toSorted());
  expect(await threadStatuses(design)).toEqual({
    [open.id]: 'resolved', [addressed.id]: 'resolved', [alreadyResolved.id]: 'resolved',
    [otherPage.id]: 'resolved', [otherCanvas.id]: 'open',
  });
});

test('blocks duplicate submission and reports a partial close after a thread changes', async ({ design, page }) => {
  const changed = await createComment(design);
  const unchanged = await createComment(design, landing, 'hero-title');
  let releaseWrites = () => {};
  const heldWrites = new Promise<void>(resolve => { releaseWrites = resolve; });
  const writes: string[] = [];
  await page.route(statusOperation, async route => {
    const { threadId } = setThreadStatusInputSchema.parse(route.request().postDataJSON());
    writes.push(threadId);
    await heldWrites;
    await route.continue();
  });

  await openLanding(page, design);
  await allComments(page).click();
  await allComments(page).click({ button: 'right' });
  await expect(closeAll(page)).toHaveText('Закрыть все обсуждения (2)');
  const firstWrite = page.waitForRequest(statusOperation);
  await closeAll(page).click();
  try {
    await firstWrite;
    await allComments(page).click({ button: 'right' });
    await expect(closeAll(page)).toBeDisabled();
    await closeAll(page).click({ force: true });
    expect(writes.filter(id => id === changed.id).length).toBeLessThanOrEqual(1);
    await design.client.operation('design_reply_comment', {
      workingCopyId: design.workingCopyId, threadId: changed.id, expectedThreadVersion: changed.threadVersion,
      body: 'Updated this discussion while the batch was in flight.',
    }, threadSchema);
  } finally {
    releaseWrites();
  }
  await expect(page.getByRole('status').filter({ hasText: 'Закрыто 1 из 2. Не удалось подтвердить закрытие остальных обсуждений.' })).toBeVisible();
  await contextMenu(page).press('Escape');
  await panel(page).getByRole('button', { name: 'Закрытые 1', exact: true }).click();
  await expect(row(page, unchanged.id)).toHaveClass(/\bresolved\b/);
  await expect(row(page, changed.id)).toHaveClass(/\bopen\b/);
  expect(await threadStatuses(design)).toEqual({ [changed.id]: 'open', [unchanged.id]: 'resolved' });
  expect(writes.toSorted()).toEqual([changed.id, unchanged.id].toSorted());

  await allComments(page).click({ button: 'right' });
  await expect(closeAll(page)).toHaveText('Закрыть все обсуждения (1)');
  await closeAll(page).click();
  await expect(page.getByRole('status').filter({ hasText: 'Закрыто 1 обсуждение' })).toBeVisible();
  await expect(row(page, changed.id)).toHaveClass(/\bresolved\b/);
  expect(await threadStatuses(design)).toEqual({ [changed.id]: 'resolved', [unchanged.id]: 'resolved' });
});

test('keeps a discussion open when its artboard leaves the page before Close all', async ({ design, page }) => {
  const thread = await createComment(design);
  await openLanding(page, design);
  await allComments(page).click({ button: 'right' });
  await expect(closeAll(page)).toHaveText('Закрыть все обсуждения (1)');

  const contextOperation = '**/api/operations/design_get_context';
  let releaseRefresh = () => {};
  const heldRefresh = new Promise<void>(resolve => { releaseRefresh = resolve; });
  await page.route(contextOperation, async route => {
    await heldRefresh;
    await route.continue();
  });
  try {
    const { workingCopyId, contentRevision } = design;
    const refreshing = page.waitForRequest(contextOperation);
    const [moved] = await Promise.all([
      design.client.operation('design_mutate_topology', {
        workingCopyId, expectedRevision: contentRevision, operationId: randomUUID(),
        kind: 'move', entity: 'artboard', id: landing, parentId: 'page-admin', value: { order: 7 },
      }, applySchema),
      refreshing,
    ]);
    expect(moved.contentRevision).not.toBe(contentRevision);
    await expect(page.locator(`article[data-artboard-id="${landing}"]`)).toHaveAttribute('data-page-id', 'page-landing');

    const closing = page.waitForResponse(statusOperation);
    await closeAll(page).click();
    const response = await closing;
    expect(response.status()).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: 'source_conflict' } });
    await expect(page.getByRole('status').filter({ hasText: 'Закрыто 0 из 1. Не удалось подтвердить закрытие остальных обсуждений.' })).toBeVisible();

    for (const oldScope of [{ pageId: 'page-landing' }, { canvasId: 'canvas-landing' }]) {
      await design.client.failure('design_set_comment_status', {
        workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion, status: 'resolved',
        scope: { ...oldScope, expectedRevision: moved.contentRevision },
      }, 409, ['source_conflict']);
    }
    const movedDiscussions = await design.client.operation('design_list_comments', {
      workingCopyId, pageId: 'page-admin', waitForOriginals: false,
    }, commentsSchema);
    expect(movedDiscussions.threads.map(item => item.thread)).toMatchObject([
      { id: thread.id, threadVersion: thread.threadVersion, status: 'open' },
    ]);
  } finally {
    releaseRefresh();
  }
});

test('external users can close their discussions within their existing project permissions', async () => {
  const fixture = await externalEditorFixture({ tls: true });
  try {
    const browser = await fixture.launchBrowser();
    try {
      const { workingCopyId, projectId } = fixture.a;
      const addDiscussion = async (role: FixtureRole) => {
        const { headers } = await fixture.session(role);
        const render = await fixture.success('design_render', { workingCopyId, artboardId: landing }, headers);
        return fixture.success('design_create_comment', {
          workingCopyId,
          target: { kind: 'node', projectId, artboardId: landing, nodeId: 'hero-primary' },
          observed: {
            renderId: render.renderId, contentRevision: render.contentRevision, theme: render.theme,
            scenario: render.scenario, viewport: render.viewport, scroll: { x: 0, y: 0 },
          },
          body: `Discussion from the ${role}`,
        }, headers);
      };
      const own = await addDiscussion('client');
      const other = await addDiscussion('designer');
      const url = `${fixture.controlOrigin}/?workingCopyId=${workingCopyId}&artboardId=${landing}`;

      const clientPage = await browser.newPage({ locale: 'ru-RU' });
      await signIn(clientPage, fixture.controlOrigin, fixtureEmail('client'), admin.password, 'ru');
      await clientPage.goto(url);
      await allComments(clientPage).click();
      await allComments(clientPage).click({ button: 'right' });
      await expect(closeAll(clientPage)).toHaveText('Закрыть все обсуждения (1)');
      await closeAll(clientPage).click();
      await expect(clientPage.getByRole('status').filter({ hasText: 'Закрыто 1 обсуждение' })).toBeVisible();
      await panel(clientPage).getByRole('button', { name: 'Закрытые 1', exact: true }).click();
      await expect(row(clientPage, own.id)).toHaveClass(/\bresolved\b/);
      await expect(row(clientPage, other.id)).toHaveClass(/\bopen\b/);

      const reviewerPage = await browser.newPage({ locale: 'ru-RU' });
      await signIn(reviewerPage, fixture.controlOrigin, fixtureEmail('reviewer'), admin.password, 'ru');
      await reviewerPage.goto(url);
      await allComments(reviewerPage).click({ button: 'right' });
      await expect(closeAll(reviewerPage)).toBeDisabled();

      const { headers } = await fixture.session('admin');
      const { threads } = await fixture.success('design_list_comments', { workingCopyId }, headers);
      expect(Object.fromEntries(threads.map(({ thread }) => [thread.id, thread.status]))).toEqual({
        [own.id]: 'resolved', [other.id]: 'open',
      });
    } finally { await browser.close(); }
  } finally { await fixture.close(); }
});
