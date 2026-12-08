import { reviewAction } from '../fixtures/review-menu.js';
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import sharp from 'sharp';
import { z } from 'zod';
import { projectEventsSchema } from '../../src/contracts/project-events.js';
import { renameApprovalNeighbor } from '../fixtures/approval-source-edit.js';
import { result } from '../fixtures/external-account.js';
import { signIn, verifyAccountUi } from '../fixtures/external-account-browser.js';
import { externalEditorFixture, fixtureEmail, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { externalMcp } from '../fixtures/external-mcp.js';
import { admin } from '../fixtures/external-network.js';
import { expectTabFocus, focusThemes } from '../fixtures/focus-styles.js';
import { bridgeCli, bridgeCliEnv } from '../fixtures/external-bridge-cli.js';
import { issuePat } from '../fixtures/external-oauth.js';
import { alpha, beta, t3Fixture } from '../fixtures/t3code.js';
import { t3Target } from './agent-delivery-steps.js';

const desktopId = 'artboard-landing-desktop';
const mobileId = 'artboard-landing-mobile';
const reviewPanel = (page: Page) => page.getByRole('complementary', { name: 'Artboard review' });
const artboard = (page: Page, id: string) => page.locator(`article[data-artboard-id="${id}"]`);
const chip = (page: Page, id: string) => artboard(page, id).locator('.artboard-approval-chip');

let fx: ExternalEditorFixture;
let browser: Browser;
test.beforeAll(async () => {
  fx = await externalEditorFixture({ tls: true });
  browser = await fx.launchBrowser();
});
test.afterAll(async () => { await browser?.close(); await fx?.close(); });

async function openCanvas(page: Page, workingCopyId = fx.a.workingCopyId) {
  await page.goto(`${fx.controlOrigin}/?workingCopyId=${workingCopyId}&artboardId=${desktopId}`);
  await expect(artboard(page, desktopId)).toHaveClass(/\bactive\b/);
  await expect(artboard(page, desktopId).locator('iframe')).toBeVisible();
}

test('a cloud reviewer can request a revision and retain concurrent photos without a connected agent', async () => {
  const context = await browser.newContext({ colorScheme: 'light', locale: 'en-US' });
  try {
    const page = await context.newPage();
    await signIn(page, fx.controlOrigin, admin.email, admin.password);
    await openCanvas(page, fx.b.workingCopyId);
    await page.getByRole('button', { name: 'Review', exact: true }).click();
    const panel = reviewPanel(page);
    // The fixture project is shared by workflow tests, so use the mobile artboard only
    // for this transition and restore its status via the same workflow operation.
    await panel.locator(`[data-approval-item="${mobileId}"] .approval-row-main`).click();
    await panel.getByRole('button', { name: 'Needs rework', exact: true }).click();
    const form = panel.getByRole('form', { name: 'Needs rework' });
    await expect(form.getByRole('button', { name: 'Choose thread' })).toHaveCount(0);
    await form.getByRole('button', { name: 'Delivery options' }).click();
    await expect(page.getByRole('menuitemradio', { name: 'Send to agent' })).toBeDisabled();
    await expect(page.getByRole('menuitemradio', { name: 'Save to pool' })).toBeDisabled();
    await page.getByRole('menuitemradio', { name: 'Revision only' }).click();
    const writes: string[] = [];
    page.on('request', request => { if (request.method() === 'POST') writes.push(request.url()); });
    await form.getByRole('textbox', { name: 'What to change?' }).fill('Adjust the mobile heading');
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(form).toBeHidden();
    await expect(chip(page, mobileId)).toHaveAttribute('data-workflow-status', 'needs_rework');
    expect(writes.some(url => url.endsWith('/approval-comment') || url.endsWith('/dispatch-agent'))).toBe(false);
    const { headers } = await fx.session('admin');
    const copy = { workingCopyId: fx.b.workingCopyId };
    const addPhoto = async (width: number) => fx.success('design_upload_review_attachment', {
      ...copy, fileName: 'cloud-layout-' + width + '.png', mimeType: 'image/png',
      base64: (await sharp({ create: { width, height: 3, channels: 3, background: '#9a654a' } }).png().toBuffer()).toString('base64'),
    }, headers);
    const first = await addPhoto(2);
    const second = await addPhoto(3);
    async function updatePhotos(attachmentIds: string[], operationId: string) {
      const current = await fx.success('design_get_artboard_workflow', copy, headers);
      await fx.success('design_set_artboard_workflow', { ...copy, artboardIds: [mobileId], statusId: 'needs_rework',
        expectedRevision: current.contentRevision, expectedReviewRevision: current.reviewRevision,
        expectedWorkflowVersion: current.workflowVersion, operationId, note: 'Cloud review draft', attachmentIds }, headers);
    }
    await updatePhotos([first.id], 'cloud-first-photo');
    await panel.getByRole('button', { name: 'Needs rework', exact: true }).click();
    const images = form.getByTestId('review-attachment-drafts').locator('img');
    const note = form.getByRole('textbox');
    await expect(images).toHaveCount(1);
    await note.fill('Edited draft with concurrent photos');
    await updatePhotos([first.id, second.id], 'cloud-second-photo');
    const reject = page.waitForResponse(response => /\/design_set_artboard_(workflow|approval)$/.test(response.url()));
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    const rejected = await reject;
    expect(rejected.status(), JSON.stringify({ request: rejected.request().postDataJSON(), result: await rejected.json() })).toBe(409);
    await expect(form.getByRole('alert')).toContainText('Review the updated attachments');
    await expect(images).toHaveCount(2);
    await expect(note).toHaveValue('Edited draft with concurrent photos');
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(form).toBeHidden();
    const review = await fx.success('design_get_artboard_workflow', copy, headers);
    expect(review.items.find(item => item.artboardId === mobileId)?.approval)
      .toMatchObject({ note: 'Edited draft with concurrent photos', attachmentIds: [first.id, second.id] });
    await fx.success('design_set_artboard_workflow', {
      ...copy, artboardIds: [mobileId], statusId: null, expectedRevision: review.contentRevision,
      expectedReviewRevision: review.reviewRevision, expectedWorkflowVersion: review.workflowVersion,
      operationId: 'clear-fixture-revision-status',
    }, headers);
  } finally { await context.close(); }
});

test('recovers cloud approval delivery after a source edit and unlocks a superseded unsaved revision', async () => {
  const session = await fx.session('admin');
  const { headers } = session;
  const { headers: collaborator } = await fx.session('admin');
  const workingCopyId = fx.b.workingCopyId;
  const copy = { workingCopyId };
  const pat = await issuePat(fx, session, 'Cloud approval recovery bridge', ['read', 'review']);
  const local = path.join(fx.directory, 'approval-recovery');
  const checkout = path.join(local, 'checkout');
  await mkdir(checkout, { recursive: true });
  const agent = await t3Fixture(local);
  await agent.configure({ omit: [beta] });
  const env = bridgeCliEnv(fx, local, { ...agent.env, TEST_BRIDGE_PAT: pat.secret });
  const bind = await bridgeCli(fx, env, ['--working-copy', workingCopyId, '--root', checkout,
    '--pat-env', 'TEST_BRIDGE_PAT'], ['bind']).exited;
  expect(bind.code, bind.stderr).toBe(0);
  const worker = bridgeCli(fx, env, ['--device-name', 'Approval recovery fixture', '--pat-env', 'TEST_BRIDGE_PAT']);
  const context = await browser.newContext({ colorScheme: 'light', locale: 'en-US' });
  const read = () => fx.success('design_get_artboard_workflow', copy, headers);
  try {
    const page = await context.newPage();
    await signIn(page, fx.controlOrigin, admin.email, admin.password);
    await openCanvas(page, workingCopyId);
    await page.getByRole('button', { name: 'Review', exact: true }).click();
    const panel = reviewPanel(page);
    await panel.locator(`[data-approval-item="${mobileId}"] .approval-row-main`).click();
    const open = () => panel.getByRole('button', { name: 'Needs rework', exact: true }).click();
    const form = panel.getByRole('form', { name: 'Needs rework' });
    await open();
    await form.getByRole('button', { name: 'Choose thread' }).click();
    await t3Target(page.getByTestId('agent-target-picker'), alpha).click();
    const note = form.getByRole('textbox');
    const send = form.getByRole('button', { name: 'Send', exact: true });
    const retry = form.getByRole('button', { name: 'Retry', exact: true });
    const saveRoute = '**/api/operations/design_set_artboard_workflow';
    const failed = { status: 503, json: { ok: false, error: { code: 'service_unavailable', message: 'Interrupted response' } } };
    const originalRevision = (await read()).contentRevision;
    let firstRequest: unknown;
    const sentNote = 'Cloud approval saved before the source edit';
    await note.fill(sentNote);
    await page.route(saveRoute, async route => {
      firstRequest = route.request().postDataJSON();
      const request = await route.request().allHeaders();
      const written = await fx.raw('/api/operations/design_set_artboard_workflow', {
        Cookie: request.cookie, 'X-CSRF-Token': request['x-csrf-token'], Origin: fx.controlOrigin,
      }, 'POST', firstRequest);
      expect(written.status).toBe(200);
      await route.fulfill(failed);
    }, { times: 1 });
    await send.click();
    await expect(retry).toBeEnabled();
    const edit = await fx.success('design_mutate_topology', renameApprovalNeighbor(workingCopyId, originalRevision, 'Cloud source changed after write'), collaborator);
    expect(edit.contentRevision).not.toBe(originalRevision);
    await expect(panel.getByText('Cloud source changed after write', { exact: true })).toBeVisible();
    const replay = page.waitForResponse(saveRoute);
    await retry.click();
    const response = await replay;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON()).toEqual(firstRequest);
    await expect(form).toBeHidden();
    await expect(panel.locator('.comment-delivery-status')).toHaveAttribute('data-delivery-status', 'accepted');
    expect((await agent.sends()).map(send => send.id)).toEqual([alpha]);
    const discussions = await fx.success('design_list_comments', { ...copy, waitForOriginals: false }, headers);
    expect(discussions.threads.map(item => item.thread)).toMatchObject([{
      target: { artboardId: mobileId }, observed: { contentRevision: originalRevision }, messages: [{ body: sentNote }],
    }]);

    await open();
    await note.fill('A cloud draft whose save never reached the server');
    await page.route(saveRoute, route => route.fulfill(failed), { times: 1 });
    await send.click();
    await expect(retry).toBeEnabled();
    await fx.success('design_mutate_topology', renameApprovalNeighbor(workingCopyId, edit.contentRevision, 'Cloud source changed before retry'), collaborator);
    const latest = await read();
    const newerNote = 'Newer approval written after the interrupted cloud save';
    await fx.success('design_set_artboard_workflow', { ...copy, artboardIds: [mobileId], statusId: 'needs_rework', note: newerNote,
      expectedRevision: latest.contentRevision, expectedWorkflowVersion: latest.workflowVersion,
      expectedReviewRevision: latest.reviewRevision, operationId: 'cloud-collaborator-revision' }, collaborator);
    await expect(panel.getByText('Cloud source changed before retry', { exact: true })).toBeVisible();
    const conflict = page.waitForResponse(saveRoute);
    await retry.click();
    const rejected = await conflict;
    expect(rejected.status()).toBe(409);
    const input = z.object({ operationId: z.string() }).parse(rejected.request().postDataJSON());
    expect(await rejected.json()).toMatchObject({ error: {
      code: 'review_conflict', details: { supersededApprovalOperationId: input.operationId },
    } });
    await form.getByRole('button', { name: 'Open current revision' }).click();
    await expect(note).toBeEditable();
    await expect(note).toHaveValue(newerNote);
    await note.fill('Editable cloud revision after recovery');
    await form.getByRole('button', { name: 'Delivery options' }).click();
    await page.getByRole('menuitemradio', { name: 'Revision only' }).click();
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(form).toBeHidden();
    const final = await read();
    expect(final.items.find(item => item.artboardId === mobileId)?.approval?.note).toBe('Editable cloud revision after recovery');
    expect(await agent.sends()).toHaveLength(1);
    await fx.success('design_set_artboard_workflow', { ...copy, artboardIds: [mobileId], statusId: null,
      expectedRevision: final.contentRevision, expectedWorkflowVersion: final.workflowVersion,
      expectedReviewRevision: final.reviewRevision, operationId: 'reset-cloud-recovery-fixture' }, headers);
    await fx.success('design_mutate_topology', renameApprovalNeighbor(workingCopyId, final.contentRevision, 'app empty'), headers);
  } finally {
    await context.close();
    await worker.close();
  }
});

for (const theme of focusThemes) {
  test(`workflow filter and batch selects show Tab focus in ${theme}`, async () => {
    const context = await browser.newContext({ colorScheme: theme, viewport: { width: 1440, height: 1000 } });
    try {
      const page = await context.newPage();
      await signIn(page, fx.controlOrigin, admin.email, admin.password);
      await openCanvas(page);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await page.getByRole('button', { name: 'Review', exact: true }).click();
      const panel = reviewPanel(page);
      await reviewAction(panel, 'Select artboards');
      const batch = panel.getByRole('combobox', { name: 'Choose status' });
      await expectTabFocus(batch, theme, { name: 'workflow-batch', select: true });
      await panel.getByRole('button', { name: 'Cancel', exact: true }).click();
      await reviewAction(panel, 'History');
      const object = panel.getByRole('combobox', { name: 'Object' });
      const event = panel.getByRole('combobox', { name: 'Event type' });
      await expectTabFocus(object, theme, { name: 'workflow-object-filter', select: true });
      await expectTabFocus(event, theme, { name: 'workflow-event-filter', select: true });
      await expect(object).toHaveCSS('box-shadow', 'none');
    } finally { await context.close(); }
  });
}

test('page navigation and the artboard menu follow live workflow status changes', async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  try {
    await signIn(page, fx.controlOrigin, admin.email, admin.password);
    const copy = { workingCopyId: fx.b.workingCopyId };
    const { headers } = await fx.session('admin');
    await openCanvas(page, copy.workingCopyId);
    const mobile = artboard(page, mobileId);
    await expect(chip(page, mobileId)).toHaveJSProperty('tagName', 'BUTTON');
    const review = await fx.success('design_get_artboard_workflow', copy, headers);
    await fx.success('design_set_artboard_workflow', { ...copy, artboardIds: [mobileId], statusId: 'pending_approval',
      expectedRevision: review.contentRevision, expectedReviewRevision: review.reviewRevision,
      expectedWorkflowVersion: review.workflowVersion, operationId: 'landing-mobile-pending' }, headers);
    await expect(chip(page, mobileId)).toHaveAttribute('data-workflow-status', 'pending_approval');

    await page.locator('.canvas-breadcrumb-trigger').click();
    await page.getByTestId('canvas-nav-panel').getByRole('button', { name: /^Overview/ }).click();
    await expect(mobile).toHaveClass(/\bactive\b/);
    const menu = page.getByTestId('helpra-context-menu');
    const statusOption = (name: string) => menu.getByRole('menuitemradio', { name, exact: true });
    const menuCheck = (name: string) => statusOption(name).locator('.helpra-context-item-check svg');
    await mobile.locator('.frame-title').click({ button: 'right' });
    await expect(menuCheck('Send for approval')).toBeVisible();
    await page.keyboard.press('Escape');

    const statusName = 'Mobile review';
    const catalog = await fx.success('design_manage_workflow_statuses', { ...copy, action: 'create', category: 'pending_approval',
      name: statusName, color: 'blue', expectedWorkflowVersion: review.workflowVersion, operationId: 'mobile-review-status' }, headers);
    const status = catalog.statuses.find(item => item.name === statusName);
    if (!status) throw new Error('Missing the custom review status.');
    await chip(page, mobileId).press('Enter');
    const assignment = page.waitForResponse('**/api/operations/design_set_artboard_workflow');
    await page.getByRole('dialog', { name: 'Artboard approval status' }).getByRole('button', { name: statusName, exact: true }).press('Enter');
    expect((await assignment).ok()).toBe(true);
    await expect(chip(page, mobileId)).toHaveAttribute('data-workflow-status', status.statusId);
    const target = { ...copy, artboardIds: [mobileId] };
    const current = await fx.success('design_get_artboard_workflow', target, headers);
    const note = 'Keep this layout for the review.';
    const saved = await fx.success('design_set_artboard_workflow', { ...target, statusId: status.statusId, note,
      expectedRevision: current.contentRevision, expectedReviewRevision: current.reviewRevision,
      expectedWorkflowVersion: current.workflowVersion, operationId: 'mobile-review-note' }, headers);
    const tooltip = `${statusName} · In review: ${note}`;
    await expect(chip(page, mobileId)).toHaveAttribute('data-tooltip', tooltip);
    await mobile.locator('.frame-title').click({ button: 'right' });
    await expect(menuCheck(statusName)).toBeVisible();
    await expect(menuCheck('Send for approval')).toHaveCount(0);
    const customGlyph = statusOption(statusName).locator('.helpra-context-item-icon .approval-glyph--pending_approval');
    await expect(customGlyph).toBeVisible();
    expect(await customGlyph.evaluate(element => getComputedStyle(element).getPropertyValue('--workflow-color').trim()))
      .toBe(await customGlyph.evaluate(element => getComputedStyle(element).getPropertyValue('--note-label-blue-dot').trim()));
    await statusOption(statusName).click();
    await expect(menu).toHaveCount(0);
    await expect(chip(page, mobileId)).toHaveAttribute('data-tooltip', tooltip);
    const persisted = await fx.success('design_get_artboard_workflow', target, headers);
    expect(persisted.reviewRevision).toBe(saved.reviewRevision);
    expect(persisted.items[0]?.approval?.note).toBe(note);

    const canvasMenu = page.locator('.project-menu-toggle');
    await canvasMenu.click();
    await page.getByRole('button', { name: 'Client app', exact: true }).click();
    await expect(artboard(page, 'artboard-app-desktop')).toHaveClass(/\bactive\b/);
    await canvasMenu.click();
    await page.getByRole('button', { name: 'Landing', exact: true }).click();
    await expect(mobile).toHaveClass(/\bactive\b/);
  } finally { await context.close(); }
});

async function pick(page: Page, trigger: Locator, option: string) {
  await trigger.click();
  await page.getByRole('option').filter({ has: page.getByText(option, { exact: true }) }).click();
}

async function addStatus(page: Page, group: string, name: string, color: string) {
  await page.getByRole('button', { name: `Add status · ${group}` }).click();
  const dialog = page.getByRole('dialog', { name: 'Add status' });
  await expect(dialog.getByRole('textbox', { name: 'Name' })).toBeFocused();
  await dialog.getByRole('textbox', { name: 'Name' }).fill(name);
  await pick(page, dialog.getByRole('combobox', { name: 'Color' }), color);
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Project statuses' }).getByText(name, { exact: true })).toBeVisible();
}

async function moveFromHeaderGap(page: Page) {
  const frame = artboard(page, desktopId);
  const header = frame.locator('.artboard-label');
  const [title, star, action] = await Promise.all([
    header.locator('.frame-title .truncate').boundingBox(),
    header.getByTestId('artboard-reference-badge').boundingBox(),
    header.getByTestId('artboard-clone-btn').boundingBox(),
  ]);
  if (!title || !star || !action) throw new Error('Missing artboard header bounds.');
  expect(star.x - (title.x + title.width)).toBeCloseTo(8, 0);
  const point = { x: (star.x + star.width + action.x) / 2, y: star.y + star.height / 2 };
  expect(await header.evaluate((element, center) => document.elementFromPoint(center.x, center.y) === element, point)).toBe(true);
  const saved = page.waitForResponse('**/api/operations/design_set_artboard_appearance');
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  await page.mouse.move(point.x + 60, point.y + 40, { steps: 6 });
  await page.mouse.up();
  expect((await saved).ok()).toBe(true);
}

test('A04 configures statuses, Canvas and Review share their IDs, and history matches HTTP and MCP', async ({}, info) => {
  const context = await browser.newContext({ colorScheme: 'light', locale: 'en-US', viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  try {
    await signIn(page, fx.controlOrigin, admin.email, admin.password);
    await page.goto(`${fx.controlOrigin}/settings/projects?project=${fx.a.projectKey}`);
    await page.setViewportSize({ width: 390, height: 400 });
    await page.getByRole('button', { name: 'Project statuses', exact: true }).click();
    const settings = page.getByRole('dialog', { name: 'Project statuses' });
    const surface = await settings.boundingBox();
    if (!surface) throw new Error('Missing project statuses dialog');
    expect(surface.x).toBeGreaterThanOrEqual(0);
    expect(surface.x + surface.width).toBeLessThanOrEqual(390);
    await page.setViewportSize({ width: 1440, height: 1000 });
    for (const group of ['In progress', 'In review', 'Needs changes', 'Approved']) {
      await expect(settings.getByRole('region', { name: group, exact: true })).toBeVisible();
    }
    await addStatus(page, 'In review', 'Waiting for copy', 'Amber');
    await addStatus(page, 'Approved', 'Signed off', 'Green');
    await settings.getByRole('button', { name: 'Edit status · Waiting for copy' }).click();
    const edit = page.getByRole('dialog', { name: 'Edit status' });
    await edit.getByRole('textbox', { name: 'Name' }).fill('Copy review');
    await pick(page, edit.getByRole('combobox', { name: 'Color' }), 'Custom color');
    await edit.getByRole('textbox', { name: 'HEX color' }).fill('#365CC7');
    await edit.getByRole('button', { name: 'Save', exact: true }).click();
    await settings.getByRole('button', { name: 'Move up · Copy review' }).click();
    const reviewRows = settings.getByRole('region', { name: 'In review', exact: true }).locator('[data-workflow-status-row]');
    await expect(reviewRows.first()).toContainText('Copy review');
    await verifyAccountUi(page, 1440, 'light');
    await page.screenshot({ path: info.outputPath('project-statuses-light-en.png'), animations: 'disabled' });
    await page.setViewportSize({ width: 390, height: 400 });
    await verifyAccountUi(page, 390, 'light');
    expect(await settings.locator('.helpra-modal__body').evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
    await settings.getByRole('region', { name: 'Approved', exact: true }).getByRole('button', { name: 'Edit status · Signed off' }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('project-statuses-narrow.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await expect(settings).toHaveCount(0);

    await page.setViewportSize({ width: 1440, height: 1000 });
    const { headers } = await fx.session('admin');
    const copy = { workingCopyId: fx.a.workingCopyId };
    await fx.success('design_set_artboard_reference', { ...copy, artboardId: desktopId, isReference: true,
      expectedRevision: fx.a.contentRevision, operationId: 'custom-approval-reference' }, headers);
    await openCanvas(page);
    const reviewButton = page.getByRole('button', { name: 'Review', exact: true });
    await page.mouse.move(0, 100);
    await expect(page.locator('.app-header').getByTestId('ide-status-indicator')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(reviewButton).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await reviewButton.click();
    await expect(reviewButton).toHaveCSS('background-color', 'rgb(252, 251, 249)');
    await reviewButton.click();
    const catalog = await fx.success('design_list_workflow_statuses', copy, headers);
    const pending = catalog.statuses.find(status => status.name === 'Copy review');
    const approved = catalog.statuses.find(status => status.name === 'Signed off');
    if (!pending || !approved) throw new Error('Custom statuses were not saved.');
    expect(pending.color).toBe('#365CC7');

    await chip(page, desktopId).press('Enter');
    const inline = page.getByRole('dialog', { name: 'Artboard approval status' });
    await expect(inline.getByRole('button', { name: 'Copy review', exact: true })).toBeVisible();
    await inline.getByRole('button', { name: 'Copy review', exact: true }).press('Enter');
    await expect(chip(page, desktopId)).toHaveAttribute('data-workflow-status', pending.statusId);
    await expect(chip(page, desktopId)).toHaveAccessibleDescription(/In review/);
    await moveFromHeaderGap(page);
    await expect(page.getByTestId('header-approvals-count')).toHaveText('1');
    await expect(reviewButton).toHaveCSS('background-color', 'rgb(252, 251, 249)');
    await reviewButton.click();
    const panel = reviewPanel(page);
    await expect(panel.locator(`[data-workflow-group="${pending.statusId}"]`)).toContainText('landing desktop');
    await expect(panel.getByRole('combobox', { name: 'Filter by status' })).toHaveCount(0);
    await expect(panel.getByRole('combobox', { name: 'Choose status' })).toHaveCount(0);
    await reviewAction(panel, 'Copy review');
    await expect(panel.locator('[data-approval-item]')).toHaveCount(1);
    await reviewAction(panel, 'All statuses');
    await reviewAction(panel, 'Select artboards');
    await panel.getByRole('checkbox', { name: 'landing desktop', exact: true }).check();
    await panel.getByRole('checkbox', { name: 'landing mobile', exact: true }).check();
    await pick(page, panel.getByRole('combobox', { name: 'Choose status' }), 'Copy review');
    const assign = page.waitForResponse('**/api/operations/design_set_artboard_workflow');
    await panel.getByRole('button', { name: 'Apply', exact: true }).click();
    expect((await assign).ok()).toBe(true);
    await expect(panel.getByTestId('approvals-queue-position')).toHaveText(/\/ 2$/);

    const approve = page.waitForResponse('**/api/operations/design_set_artboard_workflow');
    await panel.getByTestId('approvals-active-actions').getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menu', { name: 'More actions' }).getByRole('menuitemradio', { name: 'Signed off' }).click();
    expect((await approve).ok()).toBe(true);
    await expect(artboard(page, mobileId)).toHaveClass(/\bactive\b/);
    await expect(panel.getByTestId('approvals-queue-position')).toHaveText('1 / 1');
    await expect(chip(page, desktopId)).toHaveAttribute('data-workflow-status', approved.statusId);
    const { items } = await fx.success('design_list_project_events', { ...copy, entityId: desktopId }, headers);
    const transition = items[0];
    if (!transition) throw new Error('Missing status transition.');
    expect(transition).toMatchObject({ from: { statusId: pending.statusId }, to: { statusId: approved.statusId } });
    await reviewAction(panel, 'History');
    const event = panel.locator(`[data-event-id="${transition.eventId}"]`);
    await expect(event).toContainText('Copy review');
    await expect(event).toContainText('Signed off');
    await expect(event).toContainText(admin.name);
    await expect(event.locator('time')).toHaveAttribute('datetime', transition.at);
    const http = result(await fx.raw(`/api/external/projects/${fx.a.projectKey}/events?entityId=${desktopId}`, headers), projectEventsSchema);
    const mcp = await externalMcp(fx, 'developer');
    expect((await mcp.call('design_list_project_events', { ...copy, entityId: desktopId })).data).toEqual(http);
    expect(http.items[0]).toEqual(transition);
    await pick(page, panel.getByRole('combobox', { name: 'Object' }), 'Selected artboard');
    await expect(event).toHaveCount(0);
    await expect(panel.locator('[data-event-id]').first()).toContainText('landing mobile');
    await verifyAccountUi(page, 1440, 'light');
    await page.screenshot({ path: info.outputPath('workflow-history-light-en.png'), animations: 'disabled' });

    await reviewAction(panel, 'Project statuses');
    await settings.getByRole('button', { name: 'Archive status · Signed off' }).click();
    const archive = page.getByRole('dialog', { name: 'Archive status' });
    await expect(archive).toContainText('Artboards with this status (1) will move to “Approved”.');
    await archive.getByRole('button', { name: 'Archive', exact: true }).click();
    await expect(settings).toBeVisible();
    await expect(settings.getByText('Signed off', { exact: true })).toHaveCount(0);
    const assigned = await fx.success('design_get_artboard_workflow', { ...copy, artboardIds: [desktopId] }, headers);
    expect(assigned.items[0]?.statusId).toBe('approved');
    expect((await fx.success('design_list_project_events', { ...copy, entityId: desktopId }, headers))
      .items.map(item => item.eventId)).toContain(transition.eventId);

    await page.goto(fx.controlOrigin);
    const projectRow = page.locator(`[data-working-copy-id="${fx.a.workingCopyId}"]`);
    await expect(projectRow.getByText('1 pending approval', { exact: true })).toBeVisible();
    await openCanvas(page);
    await page.getByRole('button', { name: 'Review', exact: true }).click();
    await reviewAction(panel, 'Project statuses');
    await settings.getByRole('button', { name: 'Edit status · Copy review' }).click();
    await pick(page, edit.getByRole('combobox', { name: 'Category' }), 'Needs changes');
    await edit.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(settings.getByRole('region', { name: 'Needs changes', exact: true }).getByText('Copy review', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(chip(page, mobileId)).toHaveAttribute('data-workflow-status', pending.statusId);
    await expect(chip(page, mobileId)).toHaveAccessibleDescription(/Needs changes/);
    await expect(page.getByTestId('header-approvals-count')).toHaveCount(0);
  } finally { await context.close(); }
});

test('Review overflow applies an external custom workflow status with the keyboard', async () => {
  const context = await browser.newContext({ colorScheme: 'light' });
  try {
    const page = await context.newPage();
    const { headers } = await fx.session('admin');
    const copy = { workingCopyId: fx.b.workingCopyId };
    const { workflowVersion } = await fx.success('design_get_artboard_workflow', copy, headers);
    const name = 'Signed off in Review';
    const catalog = await fx.success('design_manage_workflow_statuses', {
      ...copy, action: 'create', category: 'approved', name, color: 'green',
      expectedWorkflowVersion: workflowVersion, operationId: 'create-review-overflow-status',
    }, headers);
    const status = catalog.statuses.find(item => item.name === name);
    if (!status) throw new Error('Missing the custom review status');

    await signIn(page, fx.controlOrigin, admin.email, admin.password);
    await openCanvas(page, copy.workingCopyId);
    await page.getByRole('button', { name: 'Review', exact: true }).click();
    const panel = reviewPanel(page);
    await panel.locator(`[data-approval-item="${desktopId}"] .approval-row-main`).click();
    await panel.getByTestId('approvals-active-actions').getByRole('button', { name: 'More actions' }).press('ArrowDown');
    const menu = page.getByRole('menu', { name: 'More actions' });
    const selected = menu.getByRole('menuitemradio', { name });
    await expect(selected).toHaveAttribute('aria-checked', 'false');
    await expect(menu.getByRole('menuitem').first()).toBeFocused();
    await page.keyboard.press('End');
    await expect(selected).toBeFocused();
    const response = page.waitForResponse('**/api/operations/design_set_artboard_workflow');
    await page.keyboard.press('Enter');
    expect((await response).ok()).toBe(true);
    await expect(menu).toHaveCount(0);
    await expect(chip(page, desktopId)).toHaveAttribute('data-workflow-status', status.statusId);
  } finally { await context.close(); }
});

test('an open history refreshes on incoming events, role change and a different signed-in user', async ({}, info) => {
  const context = await browser.newContext({ colorScheme: 'dark', locale: 'en-US', viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  try {
    const { headers } = await fx.session('designer');
    const adminSession = await fx.session('admin');
    const copy = { workingCopyId: fx.a.workingCopyId };
    let current = await fx.success('design_get_artboard_workflow', copy, headers);
    async function transition(index: number) {
      current = await fx.success('design_set_artboard_workflow', { ...copy, artboardIds: [desktopId],
        statusId: index % 2 ? 'pending_approval' : 'needs_rework', expectedRevision: current.contentRevision,
        expectedReviewRevision: current.reviewRevision, expectedWorkflowVersion: current.workflowVersion,
        operationId: `workflow-paged-${index}` }, headers);
    }
    for (let index = 1; index <= 22; index += 1) await transition(index);
    await signIn(page, fx.controlOrigin, fixtureEmail('designer'), admin.password);
    await openCanvas(page);
    await page.getByTestId('tool-pencil').click();
    const canvas = page.locator('.canvas-space');
    const camera = await canvas.getAttribute('style');
    await page.getByRole('button', { name: 'Review', exact: true }).click();
    const panel = reviewPanel(page);
    await reviewAction(panel, 'History');
    await pick(page, panel.getByRole('combobox', { name: 'Object' }), 'Selected artboard');
    await pick(page, panel.getByRole('combobox', { name: 'Event type' }), 'Statuses and notes');
    const history = panel.locator('[data-event-id]');
    await expect(history).toHaveCount(20);
    await panel.getByRole('button', { name: 'Show more' }).press('Enter');
    await expect.poll(() => history.count()).toBeGreaterThan(20);
    const previousHead = await history.first().getAttribute('data-event-id');
    await transition(23);
    await expect(history.first()).not.toHaveAttribute('data-event-id', previousHead ?? '');
    await expect.poll(() => history.count()).toBeGreaterThan(20);
    await expect(canvas).toHaveAttribute('style', camera ?? '');
    await expect(artboard(page, desktopId)).toHaveClass(/\bactive\b/);
    await expect(page.getByTestId('tool-pencil')).toHaveAttribute('aria-pressed', 'true');
    await page.screenshot({ path: info.outputPath('workflow-history-dark-en.png'), animations: 'disabled' });

    const route = `/api/external/admin/projects/${fx.a.projectKey}/members/${fx.memberIds.designer}`;
    expect((await fx.raw(route, { ...adminSession.headers, 'If-Match': '"1"' }, 'PUT', { overrideRole: 'developer' })).status).toBe(200);
    await expect(panel.getByRole('region', { name: 'History' })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Trash', exact: true })).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Project statuses' })).toHaveCount(0);
    await expect(history.first()).toContainText('designer');
    const retainedEventId = await history.first().getAttribute('data-event-id');
    await expect(canvas).toHaveAttribute('style', camera ?? '');
    await expect(chip(page, desktopId)).not.toHaveJSProperty('tagName', 'BUTTON');

    const catalog = await fx.success('design_list_workflow_statuses', copy, adminSession.headers);
    const created = await fx.success('design_manage_workflow_statuses', { ...copy, action: 'create', category: 'approved',
      name: 'Ready for engineering', color: 'green', expectedWorkflowVersion: catalog.workflowVersion, operationId: 'client-approved-custom',
    }, adminSession.headers);
    const approved = created.statuses.find(status => status.name === 'Ready for engineering');
    if (!approved) throw new Error('Missing client approval status.');
    const other = await fx.session('client');
    const [name, value] = other.headers.Cookie.split('=');
    if (!name || !value) throw new Error('Missing fixture session.');
    await context.addCookies([{ name, value, url: fx.controlOrigin, secure: true, httpOnly: true, sameSite: 'Strict' }]);
    await expect(chip(page, desktopId)).toHaveJSProperty('tagName', 'BUTTON');
    await expect(panel.getByRole('region', { name: 'History' })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Trash', exact: true })).toHaveCount(0);
    await expect(history.first()).toContainText('Ready for engineering');
    await expect(panel.locator(`[data-event-id="${retainedEventId}"]`)).toContainText('designer');
    await chip(page, desktopId).click();
    const status = page.getByRole('dialog', { name: 'Artboard approval status' });
    await expect(status.getByRole('group', { name: 'In review' })).toHaveCount(0);
    await expect(status.getByRole('button', { name: 'Approved', exact: true })).toBeVisible();
    await expect(status.getByRole('button', { name: 'Clear status', exact: true })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('workflow-picker-dark-en.png'), animations: 'disabled' });
    await status.getByRole('button', { name: 'Ready for engineering', exact: true }).press('Enter');
    await expect(chip(page, desktopId)).toHaveAttribute('data-workflow-status', approved.statusId);
    await expect(history.first()).toContainText('Ready for engineering');
    await expect(panel).toBeVisible();
  } finally { await context.close(); }
});
