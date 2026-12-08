import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { z } from 'zod';
import { listArtboardApprovalsOutputSchema } from '../../src/contracts/artboard-approval.js';
import type { WorkflowStatus } from '../../src/contracts/workflow.js';
import { signIn } from '../fixtures/external-account-browser.js';
import { externalEditorFixture, fixtureEmail, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { expect, test, type DesignScenario } from './fixture.js';
import { applySchema } from './schemas.js';
import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';

const desktop = 'artboard-landing-desktop';
const mobile = 'artboard-landing-mobile';
const desktopName = 'landing desktop';
const mobileName = 'landing mobile';
const panel = (page: Page) => page.getByTestId('canvas-nav-panel');
const row = (page: Page, name: string) => panel(page).getByRole('button', { name, exact: true });
const menu = (page: Page) => page.getByTestId('helpra-context-menu');
const frame = (page: Page, id: string) => page.locator(`article.artboard[data-artboard-id="${id}"]`);
const appearancePath = '**/api/operations/design_set_artboard_appearance';
const approvalPath = '**/api/operations/design_set_artboard_approval';
const workflowPath = '**/api/operations/design_set_artboard_workflow';

test('opens the same artboard actions by button and right click without selecting a different artboard', async ({ design, page }) => {
  await openNav(page, design.controlOrigin, design.workingCopyId);
  const actions = panel(page).getByRole('button', { name: `Действия с макетом ${mobileName}`, exact: true });
  await actions.click();
  await expect(actions).toHaveAttribute('aria-expanded', 'true');
  const visibleActions = await menu(page).getByRole('menuitem').allTextContents();
  expect(visibleActions).toContain('Переименовать');
  await expect(row(page, desktopName)).toHaveAttribute('aria-current', 'true');
  await actions.press('Escape');
  await expect(actions).toHaveAttribute('aria-expanded', 'false');
  await expect(actions).toBeFocused();

  await actions.press('Enter');
  await expect(menu(page)).toBeVisible();
  await actions.click();
  await expect(menu(page)).toBeHidden();

  await row(page, mobileName).click({ button: 'right' });
  await expect(menu(page).getByRole('menuitem')).toHaveText(visibleActions);
  await expect(row(page, desktopName)).toHaveAttribute('aria-current', 'true');
});

async function openNav(page: Page, origin: string, workingCopyId: string, artboardId = desktop) {
  const query = new URLSearchParams({ workingCopyId, artboardId });
  await page.goto(`${origin}/?${query}`);
  await page.getByTestId('canvas-breadcrumb').locator('.canvas-breadcrumb-trigger').click();
  await expect(row(page, desktopName)).toBeVisible();
}

function seedPending(design: DesignScenario, artboardIds: string[], expectedRevision = design.contentRevision) {
  return design.client.operation('design_set_artboard_approval', {
    workingCopyId: design.workingCopyId, expectedRevision, artboardIds, status: 'pending_approval',
  }, z.object({ reviewSequence: z.number() }));
}

async function seedScrollableArtboards(design: DesignScenario) {
  const schema = applySchema.extend({ artboardId: z.string() });
  const name = 'Review frame 10';
  let revision = design.contentRevision;
  let artboardId: string | undefined;
  for (let index = 1; index <= 12; index += 1) {
    const boardName = `Review frame ${String(index).padStart(2, '0')}`;
    const created = await design.client.operation('design_create_artboard', {
      workingCopyId: design.workingCopyId, expectedRevision: revision, operationId: randomUUID(), pageId: 'page-landing',
      name: boardName, mode: 'empty_sketch', viewport: { width: 320, height: 240 },
      placement: { mode: 'exact', x: index * 360, y: 1200, avoidOverlap: false },
    }, schema);
    revision = created.contentRevision;
    if (boardName === name) artboardId = created.artboardId;
  }
  if (!artboardId) throw new Error('Missing the lower artboard');
  await seedPending(design, [artboardId], revision);
  return { artboardId, name };
}

async function seedWorkflowStatuses(fixture: ExternalEditorFixture, statuses: readonly Pick<WorkflowStatus, 'category' | 'name' | 'color'>[]) {
  const workingCopyId = fixture.a.workingCopyId;
  const { headers } = await fixture.session('admin');
  const review = await fixture.success('design_get_artboard_workflow', { workingCopyId }, headers);
  let workflowVersion = review.workflowVersion;
  const created = new Map<string, WorkflowStatus>();
  for (const status of statuses) {
    const catalog = await fixture.success('design_manage_workflow_statuses', { workingCopyId, action: 'create', ...status,
      expectedWorkflowVersion: workflowVersion, operationId: randomUUID() }, headers);
    workflowVersion = catalog.workflowVersion;
    const item = catalog.statuses.find(candidate => candidate.name === status.name);
    if (!item) throw new Error('Missing custom status ' + status.name);
    created.set(status.name, item);
  }
  return { workingCopyId, headers, review, workflowVersion, created };
}

async function expectMobileCentered(page: Page) {
  const paper = frame(page, mobile).locator('.artboard-paper');
  await expect.poll(async () => {
    const [scene, left, box] = await Promise.all([
      page.locator('.workspace').boundingBox(), panel(page).boundingBox(), paper.boundingBox(),
    ]);
    if (!scene || !left || !box) return false;
    const center = box.x + box.width / 2;
    const beside = (left.x + left.width + 12 + scene.x + scene.width - 40) / 2;
    const below = scene.x + scene.width / 2;
    return (box.x >= left.x + left.width && Math.abs(center - beside) < 10) ||
      (box.y >= left.y + left.height && Math.abs(center - below) < 10);
  }).toBe(true);
}

const glyphs = ['in_progress', 'pending_approval', 'approved', 'needs_rework'];
const locales = {
  ru: { theme: 'dark', play: 'Просмотр макета', rename: 'Переименовать', delete: 'Удалить', heading: 'Статус одобрения',
    statuses: ['В работе', 'На одобрение', 'Одобрено', 'На переделку'],
    conflict: 'Данные проекта изменились. Проверьте текущие значения и повторите действие.' },
  en: { theme: 'light', play: 'Play artboard', rename: 'Rename', delete: 'Delete', heading: 'Approval status',
    statuses: ['In progress', 'Send for approval', 'Approved', 'Needs rework'],
    conflict: 'The project changed. Check the latest values and try again.' },
} as const;

for (const [locale, copy] of Object.entries(locales)) {
  test(`page artboard actions use the shared context menu in ${copy.theme} ${locale}`, async ({ design, page }, info) => {
    await seedPending(design, [desktop]);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.addInitScript(({ theme, locale }) => {
      if (window !== window.top) return;
      localStorage.setItem('helpra-design-ui-theme', theme);
      localStorage.setItem('helpra.ui.language', locale);
      if (locale === 'en') {
        window.helpraDesignHost = {
          getContext: async () => ({ host: 'desktop', authMode: 'trusted-local', theme, locale,
            activeAgent: null, availableAgents: [],
            capabilities: { sendToAgent: false, nativeContextMenu: true, revealInFolder: false, fullscreenToggle: false } }),
          onContextChanged: () => () => {},
          sendToAgent: async () => ({ delivered: false }),
          contextMenu() {},
        };
      }
    }, { theme: copy.theme, locale });
    await openNav(page, design.controlOrigin, design.workingCopyId);
    await expect(page.locator('html')).toHaveAttribute('data-theme', copy.theme);
    await expect(frame(page, desktop).frameLocator('iframe').getByRole('heading', { name: 'Good work starts with a clear space.' })).toBeAttached();
    const target = row(page, desktopName);
    await target.click({ button: 'right' });
    const surface = menu(page);
    await expect(surface).toBeVisible();
    await expectCompactPopup(surface, copy.theme, 'lift');
    await expect(surface.getByText(copy.heading, { exact: true })).toHaveCount(0);
    await expect(surface.getByRole('separator')).toHaveCount(2);
    for (const separator of await surface.getByRole('separator').all()) await expect(separator).toHaveCSS('height', '1px');
    const items = surface.locator(':scope > button');
    await expect(items).toHaveText([copy.play, copy.rename, ...copy.statuses, copy.delete]);
    const icons = surface.locator('.helpra-context-item-icon svg');
    await expect(icons).toHaveCount(7);
    const centers = await icons.evaluateAll(elements => elements.map(element => {
      const { x, width } = element.getBoundingClientRect();
      return x + width / 2;
    }));
    expect(new Set(centers).size).toBe(1);
    for (const [index, status] of copy.statuses.entries()) {
      await expect(surface.getByRole('menuitemradio', { name: status }).locator(`.approval-glyph--${glyphs[index]} svg`)).toBeVisible();
    }
    const active = surface.getByRole('menuitemradio', { checked: true });
    await expect(active).toHaveText(copy.statuses[1]);
    await expect(active).toHaveCSS('border-top-width', '0px');
    const tint = await active.evaluate(element => {
      const probe = document.createElement('span');
      probe.style.backgroundColor = 'var(--selectable-selected-bg)';
      element.append(probe);
      const background = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return background;
    });
    await expect(active).toHaveCSS('background-color', tint);
    const check = await active.locator('.helpra-context-item-check svg').boundingBox();
    const label = await active.locator('.helpra-context-item-label').boundingBox();
    expect(check?.x ?? 0).toBeGreaterThan((label?.x ?? 0) + (label?.width ?? 0));
    await expect(surface.getByRole('menuitem', { name: copy.delete })).toHaveClass(/\bdanger\b/);
    await page.screenshot({ path: info.outputPath(`nav-artboard-${copy.theme}.png`), animations: 'disabled' });

    await page.keyboard.press('Escape');
    await expect(surface).toHaveCount(0);
    await target.click({ button: 'right' });
    await panel(page).locator('.canvas-nav-section-head').first().click();
    await expect(surface).toHaveCount(0);
    await target.click({ button: 'right' });
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await expect(surface).toHaveCount(0);
    await target.click({ button: 'right' });
    const viewport = { width: 380, height: 350 };
    await page.setViewportSize(viewport);
    await expect(surface).toHaveCount(0);
    await target.scrollIntoViewIfNeeded();
    const anchor = await target.boundingBox();
    if (!anchor) throw new Error('Missing row bounds.');
    const position = { x: Math.floor(anchor.width) - 12, y: Math.floor(anchor.height / 2) };
    await target.click({ button: 'right', position });
    await expect(surface).toBeVisible();
    const bounds = await surface.boundingBox();
    if (!bounds) throw new Error('Missing menu bounds.');
    expect(bounds.x).toBeGreaterThanOrEqual(8);
    expect(bounds.y).toBeGreaterThanOrEqual(8);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width - 8);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(viewport.height - 8);
    expect(bounds.x).toBeLessThan(anchor.x + position.x);
  });

  for (const viewport of [{ width: 900, height: 450 }, { width: 667, height: 270 }]) {
    test(`rejected approval is visible while scrolled at ${viewport.width}x${viewport.height} in ${copy.theme} ${locale}`,
      async ({ design, page }, info) => {
        const { artboardId, name } = await seedScrollableArtboards(design);
        await page.setViewportSize(viewport);
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.addInitScript(({ theme, language }) => {
          if (window !== window.top) return;
          localStorage.setItem('helpra-design-ui-theme', theme);
          localStorage.setItem('helpra.ui.language', language);
        }, { theme: copy.theme, language: locale });
        await openNav(page, design.controlOrigin, design.workingCopyId, artboardId);
        await expect(page.locator('html')).toHaveAttribute('data-theme', copy.theme);
        const target = row(page, name);
        const scroller = panel(page).locator('.canvas-nav-scroll');
        await expect(scroller.locator('.canvas-nav-artboard-btn')).toHaveCount(14);
        await target.scrollIntoViewIfNeeded();
        await expect.poll(() => scroller.evaluate(element => element.scrollTop)).toBeGreaterThan(200);
        const chip = frame(page, artboardId).locator('.artboard-approval-chip');
        const camera = page.locator('.canvas-space');
        await expect(target).toHaveAttribute('aria-current', 'true');
        await expect(chip).toHaveAttribute('data-approval-status', 'pending_approval');
        const before = await camera.getAttribute('style');
        if (before === null) throw new Error('Missing canvas transform');

        async function expectSelectionPreserved() {
          await expect(target).toHaveAttribute('aria-current', 'true');
          await expect(frame(page, artboardId)).toHaveClass(/\bactive\b/);
          await expect(camera).toHaveAttribute('style', before ?? '');
        }

        let reject = () => {};
        const withheld = new Promise<void>(resolve => { reject = resolve; });
        await page.route(approvalPath, async route => {
          await withheld;
          await route.fulfill({ status: 409, json: {
            ok: false, error: { code: 'review_conflict', message: 'Unlocalized service message.' },
          } });
        }, { times: 1 });
        await target.click({ button: 'right' });
        const request = page.waitForRequest(approvalPath);
        const response = page.waitForResponse(approvalPath);
        try {
          await menu(page).getByRole('menuitemradio', { name: copy.statuses[2], exact: true }).click();
          await request;
          await expectSelectionPreserved();
        } finally { reject(); }
        expect((await response).status()).toBe(409);
        await expect(chip).toHaveAttribute('data-approval-status', 'pending_approval');
        const alert = panel(page).getByRole('alert');
        await expect(alert).toHaveText(copy.conflict);
        await expectSelectionPreserved();
        const geometry = await alert.evaluate(element => {
          const container = element.closest('.canvas-nav-panel');
          const scroll = container?.querySelector('.canvas-nav-scroll');
          if (!container || !scroll) throw new Error('Missing navigation geometry');
          function boundsOf(target: Element) {
            const { top, bottom } = target.getBoundingClientRect();
            return { top, bottom };
          }
          return {
            alert: boundsOf(element), panel: boundsOf(container),
            scroll: boundsOf(scroll), scrollTop: scroll.scrollTop,
            inScroller: scroll.contains(element),
          };
        });
        await info.attach('approval-alert-geometry', { body: JSON.stringify(geometry), contentType: 'application/json' });
        expect(geometry.alert.top).toBeGreaterThanOrEqual(Math.max(0, geometry.panel.top));
        expect(geometry.alert.bottom).toBeLessThanOrEqual(Math.min(viewport.height, geometry.panel.bottom));
        expect(geometry.scroll.bottom - geometry.scroll.top).toBeGreaterThanOrEqual(24);
        expect(geometry.scrollTop).toBeGreaterThan(200);
        expect(geometry.inScroller ? geometry.alert.top >= geometry.scroll.top && geometry.alert.bottom <= geometry.scroll.bottom
          : geometry.alert.top >= geometry.scroll.bottom || geometry.alert.bottom <= geometry.scroll.top).toBe(true);
        await expect(alert).toBeInViewport({ ratio: 1 });
        await page.screenshot({ path: info.outputPath('pinned-approval-alert.png'), animations: 'disabled' });
      });
  }
}

test('renames the row on Enter and blur, keeps the original on cancellation, empty input and error', async ({ design, page }) => {
  await openNav(page, design.controlOrigin, design.workingCopyId);
  const nameInput = panel(page).getByRole('textbox', { name: 'Название макета' });
  const canvasTitle = frame(page, desktop).locator('.frame-title');
  const writes: unknown[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname.endsWith('/design_set_artboard_appearance')) writes.push(request.postDataJSON());
  });
  async function rename(current: string, value: string) {
    await row(page, current).click({ button: 'right' });
    await menu(page).getByRole('menuitem', { name: 'Переименовать' }).click();
    await expect(nameInput).toBeFocused();
    await expect(nameInput).toHaveValue(current);
    await nameInput.fill(value);
  }

  await rename(desktopName, 'Discard this');
  await nameInput.press('Escape');
  await expect(row(page, desktopName)).toBeFocused();
  await rename(desktopName, `  ${desktopName}  `);
  await nameInput.press('Enter');
  await expect(row(page, desktopName)).toBeVisible();
  await rename(desktopName, '   ');
  await nameInput.press('Tab');
  await expect(row(page, desktopName)).toBeVisible();
  await expect(panel(page).getByRole('alert')).toHaveText('Введите название макета.');
  await expect(canvasTitle).toHaveText(desktopName);
  expect(writes).toHaveLength(0);

  await rename(desktopName, '  Alpha home  ');
  const entered = page.waitForResponse(appearancePath);
  await nameInput.press('Enter');
  expect((await entered).ok()).toBe(true);
  await expect(row(page, 'Alpha home')).toBeVisible();
  await expect(canvasTitle).toHaveText('Alpha home');
  await rename('Alpha home', '  Beta home  ');
  const blurred = page.waitForResponse(appearancePath);
  await nameInput.press('Tab');
  expect((await blurred).ok()).toBe(true);
  await expect(row(page, 'Beta home')).toBeVisible();
  await expect(canvasTitle).toHaveText('Beta home');
  expect(writes).toMatchObject([{ artboardId: desktop, name: 'Alpha home' }, { artboardId: desktop, name: 'Beta home' }]);

  await page.route(appearancePath, route => route.fulfill({ status: 409, json: {
    ok: false, error: { code: 'source_conflict', message: 'Source changed.' },
  } }), { times: 1 });
  await rename('Beta home', 'Unsaved home');
  await nameInput.press('Enter');
  await expect(panel(page).getByRole('alert')).toHaveText('Не удалось переименовать макет.');
  await expect(row(page, 'Beta home')).toBeVisible();
  await expect(canvasTitle).toHaveText('Beta home');
  await page.reload();
  await expect(canvasTitle).toHaveText('Beta home');
});

test('approval selects and centers the following page artboard and stays on the final row', async ({ design, page }) => {
  const offPage = 'artboard-app-desktop';
  await seedPending(design, [desktop, offPage]);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openNav(page, design.controlOrigin, design.workingCopyId);
  await expect(row(page, desktopName)).toHaveAttribute('aria-current', 'true');
  const canvas = page.locator('.canvas-space');
  const before = await canvas.getAttribute('style');

  async function approve(name: string) {
    await row(page, name).click({ button: 'right' });
    const saved = page.waitForResponse(approvalPath);
    await menu(page).getByRole('menuitemradio', { name: 'Одобрено' }).click();
    expect((await saved).ok()).toBe(true);
  }

  await approve(desktopName);
  await expect(row(page, mobileName)).toHaveAttribute('aria-current', 'true');
  await expect(frame(page, mobile)).toHaveClass(/\bactive\b/);
  await expect(canvas).not.toHaveAttribute('style', before ?? '');
  await expectMobileCentered(page);

  const focused = await canvas.getAttribute('style');
  await approve(mobileName);
  await expect(frame(page, mobile)).toHaveClass(/\bactive\b/);
  await expect(row(page, mobileName)).toHaveAttribute('aria-current', 'true');
  await expect(canvas).toHaveAttribute('style', focused ?? '');
  const saved = await design.client.operation('design_list_artboard_approvals', {
    workingCopyId: design.workingCopyId,
  }, listArtboardApprovalsOutputSchema);
  const statuses = new Map(saved.artboards.map(item => [item.artboardId, item.approval?.status]));
  expect([statuses.get(desktop), statuses.get(mobile), statuses.get(offPage)]).toEqual(['approved', 'approved', 'pending_approval']);
});

test('changing Approved by QA to Approved advances selection and camera', async () => {
  const fixture = await externalEditorFixture({ tls: true });
  const browser = await fixture.launchBrowser();
  try {
    const name = 'Approved by QA';
    const { workingCopyId, headers, review, workflowVersion, created } = await seedWorkflowStatuses(fixture, [
      { name, category: 'approved', color: 'blue' },
    ]);
    const custom = created.get(name);
    if (!custom) throw new Error('Missing custom approved status');
    await fixture.success('design_set_artboard_workflow', { workingCopyId, artboardIds: [desktop], statusId: custom.statusId,
      expectedWorkflowVersion: workflowVersion, expectedReviewRevision: review.reviewRevision,
      expectedRevision: review.contentRevision, operationId: randomUUID() }, headers);
    const page = await browser.newPage({ locale: 'en-US' });
    await signIn(page, fixture.controlOrigin, fixtureEmail('designer'), admin.password);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openNav(page, fixture.controlOrigin, workingCopyId);
    await expect(row(page, desktopName)).toHaveAttribute('aria-current', 'true');
    const chip = frame(page, desktop).locator('.artboard-approval-chip');
    await expect(chip).toHaveAttribute('data-workflow-status', custom.statusId);
    const camera = page.locator('.canvas-space');
    const before = await camera.getAttribute('style');

    await row(page, desktopName).click({ button: 'right' });
    await expect(menu(page).getByRole('menuitemradio', { name, checked: true })).toBeVisible();
    const response = page.waitForResponse(workflowPath);
    await menu(page).getByRole('menuitemradio', { name: 'Approved', exact: true }).click();
    expect((await response).ok()).toBe(true);
    await expect(chip).toHaveAttribute('data-workflow-status', 'approved');
    await expect(row(page, mobileName)).toHaveAttribute('aria-current', 'true');
    await expect(frame(page, mobile)).toHaveClass(/\bactive\b/);
    await expect(camera).not.toHaveAttribute('style', before ?? '');
    await expectMobileCentered(page);
  } finally { await browser.close(); await fixture.close(); }
});

test('a short artboard menu with three custom statuses scrolls by wheel to delete', async () => {
  const fixture = await externalEditorFixture({ tls: true });
  const browser = await fixture.launchBrowser();
  try {
    const { workingCopyId } = await seedWorkflowStatuses(fixture, [
      { name: 'Design QA', category: 'pending_approval', color: 'blue' },
      { name: 'Copy review', category: 'pending_approval', color: 'amber' },
      { name: 'Ready for export', category: 'approved', color: 'green' },
    ]);
    const page = await browser.newPage({ locale: 'ru-RU', viewport: { width: 1440, height: 1000 } });
    await signIn(page, fixture.controlOrigin, fixtureEmail('designer'), admin.password, 'ru');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openNav(page, fixture.controlOrigin, workingCopyId);

    const viewport = { width: 667, height: 270 };
    await page.setViewportSize(viewport);
    await row(page, desktopName).click({ button: 'right' });
    const surface = menu(page);
    await expect(surface.getByRole('menuitemradio')).toHaveCount(7);
    await expect(surface).toHaveCSS('overflow-y', 'auto');
    const bounds = await surface.boundingBox();
    if (!bounds) throw new Error('Missing menu bounds');
    expect(bounds.x).toBeGreaterThanOrEqual(8);
    expect(bounds.y).toBeGreaterThanOrEqual(8);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width - 8);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(viewport.height - 8);
    const deleteAction = surface.getByRole('menuitem', { name: 'Удалить', exact: true });
    await expect(deleteAction).not.toBeInViewport();
    await surface.hover({ position: { x: 30, y: 30 } });
    await page.mouse.wheel(0, 300);
    await expect(surface).toBeVisible({ timeout: 2000 });
    await expect.poll(() => surface.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    await expect(deleteAction).toBeInViewport({ ratio: 1 });
    await deleteAction.click();
    const confirm = page.getByRole('dialog', { name: 'Удалить макет' });
    await expect(confirm).toBeVisible();
    await confirm.getByRole('button', { name: 'Отмена', exact: true }).click();
    await expect(confirm).toHaveCount(0);
    await expect(row(page, desktopName)).toBeVisible();
  } finally { await browser.close(); await fixture.close(); }
});

test('artboard deletion requires confirmation and cancel preserves the row', async ({ design, page }) => {
  await openNav(page, design.controlOrigin, design.workingCopyId);
  let deletions = 0;
  page.on('request', request => { if (request.url().endsWith('/design_delete_artboard')) deletions += 1; });
  const dialog = page.getByRole('dialog', { name: 'Удалить макет' });
  async function prepare() {
    await row(page, desktopName).click({ button: 'right' });
    await menu(page).getByRole('menuitem', { name: 'Удалить' }).click();
    await expect(dialog.getByText(desktopName, { exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Отмена' })).toBeFocused();
  }

  await prepare();
  await dialog.getByRole('button', { name: 'Отмена' }).click();
  await expect(dialog).toBeHidden();
  await expect(row(page, desktopName)).toBeVisible();
  await expect(frame(page, desktop)).toBeVisible();
  expect(deletions).toBe(0);
  await prepare();
  const response = page.waitForResponse('**/api/operations/design_delete_artboard');
  await dialog.getByRole('button', { name: 'Удалить', exact: true }).click();
  expect((await response).ok()).toBe(true);
  await expect(dialog).toBeHidden();
  await expect(row(page, desktopName)).toHaveCount(0);
  await expect(frame(page, desktop)).toHaveCount(0);
  await expect(row(page, mobileName)).toBeVisible();
  expect(deletions).toBe(1);
});

test('external nav displays custom statuses and limits actions to the granted permissions', async () => {
  const fixture = await externalEditorFixture({ tls: true });
  const browser = await fixture.launchBrowser();
  try {
    const { workingCopyId, headers, review, workflowVersion, created } = await seedWorkflowStatuses(fixture, [
      { name: 'Ready for QA', category: 'pending_approval', color: 'blue' },
    ]);
    const custom = created.get('Ready for QA');
    if (!custom) throw new Error('Missing custom status.');
    await fixture.success('design_set_artboard_workflow', { workingCopyId, artboardIds: [desktop], statusId: custom.statusId,
      expectedWorkflowVersion: workflowVersion, expectedReviewRevision: review.reviewRevision,
      expectedRevision: review.contentRevision, operationId: randomUUID() }, headers);

    for (const role of ['designer', 'reviewer', 'developer'] as const) {
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: 'en-US' });
      try {
        await signIn(page, fixture.controlOrigin, fixtureEmail(role), admin.password);
        await openNav(page, fixture.controlOrigin, workingCopyId);
        await expect(frame(page, desktop).locator('.artboard-approval-chip')).toHaveAttribute('data-workflow-status', custom.statusId);
        const actions = panel(page).getByRole('button', { name: `Artboard actions for ${desktopName}`, exact: true });
        await expect(actions).toHaveCount(role === 'developer' ? 0 : 1);
        await row(page, desktopName).click({ button: 'right' });
        const surface = menu(page);
        if (role === 'designer') {
          await expect(surface.getByRole('menuitemradio')).toHaveCount(5);
          await expect(surface.getByRole('menuitemradio', { name: 'Ready for QA', checked: true })).toBeVisible();
          await expect(surface.getByRole('menuitem', { name: 'Rename' })).toBeEnabled();
          await expect(surface.getByRole('menuitem', { name: 'Delete' })).toBeEnabled();
        } else if (role === 'reviewer') {
          await expect(surface.getByRole('menuitemradio')).toHaveText(['Needs rework', 'Approved']);
          await expect(surface.getByRole('menuitem')).toHaveCount(0);
        } else {
          await expect(surface).toHaveCount(0);
        }
      } finally { await page.close(); }
    }
  } finally { await browser.close(); await fixture.close(); }
});
