import { expect, test } from './fixture.js';
import { expectBottomRightToast } from '../ui/toast-geometry.js';

const connectionError = 'Cannot reach the service. Check your connection to Helpra Design.';
const operation = '**/api/operations/design_get_context';

test('stacks a connection failure and artboard feedback, keeps the canvas controls clear, and retries', async ({ design, page }, info) => {
  await page.addInitScript(() => localStorage.setItem('helpra.ui.language', 'en'));
  await page.clock.install();
  await page.route(url => url.origin === design.controlOrigin && url.pathname === '/api/events',
    route => route.fulfill({ status: 204 }));
  const initialComments = page.waitForResponse(response => response.url().endsWith('/design_list_comments') && response.ok());
  await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}&artboardId=artboard-landing-desktop`);
  await initialComments;
  const board = page.locator('article[data-artboard-id="artboard-landing-desktop"]');
  await expect(board.frameLocator('iframe').locator('body')).toBeVisible();

  await page.route(operation, route => route.abort());
  await page.clock.fastForward(12_000);
  const error = page.getByRole('alert').filter({ hasText: connectionError });
  await expectBottomRightToast(page, error);

  await board.locator('.artboard-label').click({ button: 'right' });
  await page.getByRole('menuitem', { name: /^Copy artboard\b/ }).click();
  const notice = page.getByRole('status').filter({ hasText: 'Copied “' });
  await expect(notice).toBeVisible();
  const [errorBox, noticeBox] = await Promise.all([error.boundingBox(), notice.boundingBox()]);
  if (!errorBox || !noticeBox) throw new Error('Missing stacked toast geometry');
  expect(noticeBox.y + noticeBox.height).toBeLessThan(errorBox.y);
  expect(noticeBox.x + noticeBox.width).toBeCloseTo(errorBox.x + errorBox.width, 0);
  const dismiss = notice.getByRole('button', { name: 'Dismiss message' });
  const [label, action] = await Promise.all([notice.getByText(/Copied “/).boundingBox(), dismiss.boundingBox()]);
  if (!label || !action) throw new Error('Missing toast content geometry');
  expect(label.y + label.height / 2).toBeCloseTo(action.y + action.height / 2, 0);
  await page.screenshot({ path: info.outputPath('stacked.png'), animations: 'disabled' });
  await dismiss.click();
  await expect(page.locator('.global-notice')).toHaveCount(0);

  for (const [button, panelId, right] of [['Properties', 'minimal-inspector', 320], ['All comments', 'discussions-panel', 360]] as const) {
    await page.getByRole('button', { name: button, exact: true }).click();
    await expectBottomRightToast(page, error, right);
    const panel = page.getByTestId(panelId);
    const [toast, inspector, zoom] = await Promise.all([
      error.boundingBox(), panel.boundingBox(), page.locator('.zoom-control').boundingBox(),
    ]);
    if (!toast || !inspector || !zoom) throw new Error('Missing canvas geometry');
    expect(toast.x + toast.width).toBeLessThanOrEqual(inspector.x);
    expect(toast.y).toBeGreaterThan(zoom.y + zoom.height);
    await page.screenshot({ path: info.outputPath(`${button}.png`), animations: 'disabled' });
  }
  await page.setViewportSize({ width: 420, height: 800 });
  await expectBottomRightToast(page, error);
  await expect.poll(async () => {
    const [toast, panel] = await Promise.all([error.boundingBox(), page.getByTestId('discussions-panel').boundingBox()]);
    return Boolean(toast && panel && panel.y + panel.height < toast.y);
  }).toBe(true);

  await page.unroute(operation);
  const recovery = page.waitForResponse(response => response.url().endsWith('/design_get_context') && response.ok());
  await error.getByRole('button', { name: 'Retry' }).click();
  await recovery;
  await expect(error).toBeHidden();
});

test('shows recent activity failures in a retryable toast on Home', async ({ design, page }) => {
  await page.addInitScript(() => localStorage.setItem('helpra.ui.language', 'en'));
  await page.route('**/api/operations/design_list_recents', route => route.abort(), { times: 1 });
  await page.goto(design.controlOrigin);
  const error = page.getByRole('alert').filter({ hasText: connectionError });
  await expectBottomRightToast(page, error);
  const recovery = page.waitForResponse(response => response.url().endsWith('/design_list_recents') && response.ok());
  await error.getByRole('button', { name: 'Retry' }).click();
  await recovery;
  await expect(error).toBeHidden();
});
