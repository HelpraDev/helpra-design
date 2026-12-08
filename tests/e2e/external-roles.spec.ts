import { test, expect, type Browser, type Page } from '@playwright/test';
import type { Thread } from '../../src/contracts/review.js';
import { externalEditorFixture, fixtureEmail, type ExternalEditorFixture, type FixtureRole } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';

let fx: ExternalEditorFixture;
let browser: Browser;
const boardIds = ['artboard-app-desktop', 'artboard-app-mobile'];
test.beforeAll(async () => {
  fx = await externalEditorFixture({ tls: true });
  browser = await fx.launchBrowser();
});
test.afterAll(async () => { await browser?.close(); await fx?.close(); });

async function signIn(page: Page, role: FixtureRole, copy = fx.a) {
  const params = new URLSearchParams({ workingCopyId: copy.workingCopyId, canvasId: 'canvas-app', artboardId: 'artboard-app-desktop' });
  await page.goto(`${fx.controlOrigin}/?${params}`);
  await page.getByLabel('Email', { exact: true }).fill(fixtureEmail(role));
  await page.getByLabel('Пароль', { exact: true }).fill(admin.password);
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page.locator('article[data-artboard-id="artboard-app-desktop"]')).toBeVisible();
}

function frame(page: Page, id: string) { return page.locator(`article[data-artboard-id="${id}"]`); }

async function fit(page: Page) {
  await page.getByRole('button', { name: 'Масштаб', exact: true }).click();
  await page.getByRole('button', { name: 'По экрану', exact: true }).click();
}

for (const colorScheme of ['light', 'dark'] as const) {
  test(`Client C02 preserves two live isolated React previews in ${colorScheme}`, async () => {
    const context = await browser.newContext({ colorScheme, locale: 'ru-RU', viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    try {
      await signIn(page, 'client');
      await fit(page);
      for (const id of boardIds) {
        const iframe = frame(page, id).locator('iframe');
        await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts');
        const document = iframe.contentFrame();
        await expect(document.getByRole('heading', { name: 'Good morning, Alex.' })).toBeVisible();
        await expect(frame(page, id).locator('.preview-loading')).toHaveCount(0);
        const observed = await document.locator('body').evaluate(async () => {
          await window.document.fonts.ready;
          const fonts = [...window.document.fonts].filter(font => font.status === 'loaded').map(font => font.family);
          return { origin: window.origin, fonts };
        });
        expect(observed.origin).toBe('null');
        expect(observed.fonts.some(font => font.includes('Inter'))).toBe(true);
      }
      const sources = await Promise.all(boardIds.map(id => frame(page, id).locator('iframe').getAttribute('src')));
      expect(new Set(sources).size).toBe(2);
      // Select through the opaque frame and confirm the private channel reaches the inspector.
      await page.getByRole('button', { name: 'Свойства', exact: true }).click();
      for (const id of boardIds) {
        const iframe = frame(page, id).locator('iframe');
        const box = await iframe.boundingBox();
        if (!box) throw new Error('Missing preview bounds');
        const point = await iframe.contentFrame().getByRole('heading', { name: 'Good morning, Alex.' }).evaluate(element => {
          const rect = element.getBoundingClientRect();
          return { x: (rect.left + rect.width / 2) / innerWidth, y: (rect.top + rect.height / 2) / innerHeight };
        });
        await page.mouse.click(box.x + point.x * box.width, box.y + point.y * box.height);
        await expect(frame(page, id)).toHaveClass(/\bactive\b/);
        await expect(page.getByTestId('element-properties')).toContainText('Good morning, Alex.');
      }
      await expect(page.getByTestId('minimal-inspector')).toBeVisible();
      const width = (await frame(page, 'artboard-app-desktop').boundingBox())?.width ?? 0;
      const box = await frame(page, 'artboard-app-desktop').locator('iframe').boundingBox();
      if (!box) throw new Error('Missing preview box');
      await page.mouse.move(box.x + 75, box.y + 75);
      await page.keyboard.down('Control');
      await page.mouse.wheel(0, -120);
      await page.keyboard.up('Control');
      await expect.poll(async () => (await frame(page, 'artboard-app-desktop').boundingBox())?.width ?? 0).toBeGreaterThan(width);
      await fit(page);
      await expect(page.getByTestId('tool-pencil')).toBeVisible();
      await page.getByTestId('tool-pencil').click();
      for (const id of boardIds) {
        const bounds = await frame(page, id).locator('.artboard-paper').boundingBox();
        if (!bounds) throw new Error('Missing drawing surface');
        const x = bounds.x + bounds.width * .25, y = bounds.y + bounds.height * .39;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + 24, y + 10, { steps: 5 });
        await page.mouse.up();
      }
      await expect(page.getByTestId('pencil-surface').locator('[data-draft-stroke-id]')).toHaveCount(2);
      await page.getByTestId('pencil-confirm').click();
      const composer = page.getByTestId('drawing-composer');
      await composer.getByLabel('Текст комментария к рисунку').fill(`Внешний рисунок ${colorScheme}`);
      const response = page.waitForResponse('**/api/operations/design_create_comment');
      await composer.getByRole('button', { name: 'Сохранить', exact: true }).click();
      const saved = await response;
      expect(saved.ok(), await saved.text()).toBe(true);
      const { data } = await saved.json() as { data: Thread };
      expect(data.drawingGeometry?.layers.map(layer => layer.artboardId).sort()).toEqual([...boardIds].sort());
      await expect(composer).toHaveCount(0);
    } finally { await context.close(); }
  });
}

test('Designer capabilities follow the project and Developer can inspect with no pencil', async () => {
  const context = await browser.newContext({ locale: 'ru-RU', viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  try {
    await signIn(page, 'designer');
    await expect(page.getByTestId('tool-pencil')).toBeVisible();
    await page.goto(`${fx.controlOrigin}/?workingCopyId=${fx.b.workingCopyId}&canvasId=canvas-app`);
    await expect(frame(page, 'artboard-app-desktop')).toBeVisible();
    await expect(page.getByTestId('tool-pencil')).toHaveCount(0);
    await page.keyboard.press('p');
    await expect(page.getByTestId('pencil-surface')).toHaveCount(0);
    await page.getByRole('button', { name: 'Свойства', exact: true }).click();
    await expect(page.getByTestId('minimal-inspector')).toBeVisible();
    const iframe = frame(page, 'artboard-app-desktop').locator('iframe');
    await expect(iframe).toBeVisible();
    const url = await iframe.getAttribute('src');
    expect(url).toBeTruthy();
    const admin = await fx.session('admin');
    const membership = `/api/external/admin/projects/${fx.b.projectKey}/members/${fx.memberIds.designer}`;
    expect((await fx.raw(membership, { ...admin.headers, 'If-Match': '"1"' }, 'DELETE')).status).toBe(200);
    await expect(iframe).toHaveCount(0);
    expect((await fx.raw(new URL(url ?? '').pathname, {}, 'GET', undefined, true)).status).toBe(404);
  } finally { await context.close(); }
});
