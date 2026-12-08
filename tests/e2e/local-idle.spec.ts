import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, expect } from './fixture.js';

test('local Canvas uses a quiet SSE stream and refreshes when the source changes', async ({ design, page }, info) => {
  const origin = design.controlOrigin;
  const board = 'artboard-landing-desktop';
  const url = `${origin}/?${new URLSearchParams({ workingCopyId: design.workingCopyId, artboardId: board })}`;
  const control: string[] = [];
  page.on('request', request => {
    const target = new URL(request.url());
    if (target.origin === origin && target.pathname.startsWith('/api/')) control.push(target.pathname);
  });
  const events = page.waitForResponse(response => response.url().startsWith(`${origin}/api/events?`) && response.ok());
  await page.goto(url);
  const frame = page.locator(`[data-artboard-id="${board}"] [data-preview-layer="current"] iframe`).contentFrame();
  await expect(frame.getByText(/Good work starts/i)).toBeVisible();
  await events;
  await expect(page.locator('.canvas-view')).toBeVisible();
  await page.waitForTimeout(1000);
  const settled = control.length;
  expect(control.filter(path => path.endsWith('/design_save_ui_state'))).toEqual([]);
  await page.waitForTimeout(32_000);
  const idle = control.slice(settled);
  expect(idle).toEqual([]);

  const refreshed = page.waitForResponse('**/api/operations/design_get_context');
  const source = join(design.projectRoot, 'src/landing.html');
  await writeFile(source, (await readFile(source, 'utf8')).replace('Good work starts', 'A fresh preview starts'));
  expect((await refreshed).ok()).toBe(true);
  await expect(frame.getByText(/A fresh preview starts/i)).toBeVisible();
  const saved = page.waitForResponse('**/api/operations/design_save_ui_state');
  await page.mouse.move(160, 420);
  await page.mouse.wheel(0, 110);
  expect((await saved).ok()).toBe(true);
  await info.attach('local-idle.json', { body: JSON.stringify({ idleSeconds: 32, controlRequests: idle, savedAfterCameraChange: true }), contentType: 'application/json' });
});

test('local Canvas polls when its SSE connection is unavailable', async ({ design, page }) => {
  const origin = design.controlOrigin;
  const board = 'artboard-landing-desktop';
  await page.route(target => target.origin === origin && target.pathname === '/api/events', route => route.abort());
  await page.goto(`${origin}/?${new URLSearchParams({ workingCopyId: design.workingCopyId, artboardId: board })}`);
  await expect(page.locator(`[data-artboard-id="${board}"] iframe`).contentFrame().getByText(/Good work starts/i)).toBeVisible();
  const fallback = await page.waitForResponse('**/api/operations/design_get_context', { timeout: 18_000 });
  expect(fallback.ok()).toBe(true);
});
