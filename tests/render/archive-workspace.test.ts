import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { expect, test } from 'vitest';
import { manifestSchema } from '../../src/contracts/project.js';
import { archivedScreenPoolPath, publicScreenPoolPath, screenRecipePath } from '../../src/project/screen-definitions.js';
import { renderHarness } from './harness.js';

const workspaceId = 'helpra.workspace-screen';
const archiveId = 'archive-workspace-fixture';
const entrypoint = 'src/landing.html';
const start = '<!doctype html><html lang="ru"><head><style>'
 + 'body{margin:0}.helpra-shell{display:grid;grid-template-columns:236px 1px minmax(0,1fr)}'
 + 'aside{display:flex;background:#e8e3da}main{background:#edeae5}.kbt-bar{display:flex;align-items:center;height:49px}'
 + '.helpra-sidebar__restore{width:34px;height:34px}</style></head><body>'
 + '<div class="helpra-shell"><aside class="helpra-sidebar" aria-label="Боковая панель"><div class="helpra-sidebar__brand">'
 + '<button type="button" class="helpra-sidebar__collapse" data-design-id="toggle" aria-label="Скрыть боковую панель">Меню</button>';
const end = '</div></aside><div class="helpra-panel-resizer"></div><main class="helpra-stage">'
 + '<div class="helpra-stage__body"><section class="workspace-view"><header class="kbt-bar">Главная</header></section></div></main></div>';
const selector = 'button[data-design-id="toggle"]';
const worksStart = '<!doctype html><html lang="en"><head><style>'
 + 'body{margin:0}body>div{display:flex}nav{display:flex;width:280px;transition:display .3s allow-discrete}'
 + 'main{flex:1}header{height:47px}</style></head><body><div><nav id="sidebar"><div>'
 + '<button type="button" data-design-id="toggle" aria-controls="sidebar" aria-expanded="true" aria-label="Collapse sidebar">Menu</button>';
const worksEnd = '</div></nav><main><header class="hc-top">Projects</header></main><div class="hc-wc"></div></div>';

async function archiveFixture(root: string, workspace: boolean, dynamic: boolean, parts: readonly [string, string] = [start, end]) {
 const manifest = path.join(root, 'design.manifest.json');
 const descriptor = manifestSchema.parse(JSON.parse(await readFile(manifest, 'utf8')));
 await writeFile(manifest, JSON.stringify({ ...descriptor, extensions: { componentScreens: 1 } }));
 const recipe = { schemaVersion: 1, body: [{ use: archiveId, ...(workspace ? { slots: [[{ use: workspaceId, slots: [[], []] }]] } : {}) }] };
 const tail = (dynamic ? '<script type="module" src="./sidebar.js"></script>' : '') + '</body></html>';
 const [open, close] = parts;
 const html = parts.join('') + tail;
 await Promise.all([
  writeFile(path.join(root, publicScreenPoolPath), JSON.stringify({ [workspaceId]: ['', '', ''] })),
  writeFile(path.join(root, archivedScreenPoolPath(archiveId)), JSON.stringify({ [archiveId]: workspace ? [open, close + tail] : [html] })),
  writeFile(path.join(root, screenRecipePath(entrypoint)), JSON.stringify(recipe)),
  writeFile(path.join(root, entrypoint), html),
  ...(dynamic ? [writeFile(path.join(root, 'src/sidebar.js'), `const button = document.querySelector('${selector}');
   button.onclick = () => { button.dataset.clicks = String(Number(button.dataset.clicks ?? 0) + 1); };`)] : []),
 ]);
}

test('the archived workspace lets users collapse and restore the same navigation toggle in the preview', async () => {
 const h = await renderHarness(root => archiveFixture(root, true, false));
 const browser = await chromium.launch();
 try {
  const record = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop' });
  expect(record.status).toBe('ready');
  if (!record.previewUrl) throw new Error('Missing frame URL');
  const page = await browser.newPage({ viewport: record.viewport });
  await page.goto(record.previewUrl);
  const toggle = page.locator(selector);
  const area = page.locator('main');
  const initial = await area.boundingBox();
  expect(initial).toMatchObject({ x: 237, width: record.viewport.width - 237 });
  expect(await toggle.getAttribute('aria-expanded')).toBe('true');
  const navigationId = await toggle.getAttribute('aria-controls');
  expect(navigationId).toBeTruthy();
  expect(await page.locator('aside').getAttribute('id')).toBe(navigationId);
  await toggle.click();
  expect(await page.locator('aside').isVisible()).toBe(false);
  expect(await page.locator('header').getByRole('button', { name: 'Показать боковую панель' }).count()).toBe(1);
  expect(await toggle.getAttribute('aria-expanded')).toBe('false');
  expect(await toggle.evaluate(el => el === document.activeElement)).toBe(true);
  expect(await area.boundingBox()).toMatchObject({ x: 0, width: record.viewport.width });
  await page.keyboard.press('Space');
  expect(await page.locator('aside').isVisible()).toBe(true);
  expect(await toggle.getAttribute('aria-expanded')).toBe('true');
  expect(await toggle.evaluate(el => el === document.activeElement)).toBe(true);
  expect(await area.boundingBox()).toEqual(initial);
  expect(await readFile(path.join(h.root, entrypoint), 'utf8')).toBe(start + end + '</body></html>');
 } finally { await browser.close(); await h.close(); }
});

test('works releases the whole layout column immediately and preserves its authored transition on return', async () => {
 const h = await renderHarness(root => archiveFixture(root, true, false, [worksStart, worksEnd]));
 const browser = await chromium.launch();
 try {
  const record = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop' });
  expect(record.status).toBe('ready');
  if (!record.previewUrl) throw new Error('Missing frame URL');
  const page = await browser.newPage({ viewport: record.viewport });
  await page.goto(record.previewUrl);
  const toggle = page.locator(selector);
  const area = page.locator('main');
  const initial = await area.boundingBox();
  expect(initial).toMatchObject({ x: 280 });
  await toggle.click();
  expect(await area.boundingBox()).toMatchObject({ x: 0, width: record.viewport.width });
  expect(await page.locator('header').getByRole('button', { name: 'Show sidebar' }).count()).toBe(1);
  await page.keyboard.press('Enter');
  expect(await area.boundingBox()).toEqual(initial);
  expect(await page.locator('nav').evaluate(el => getComputedStyle(el).transitionDuration)).toBe('0.3s');
 } finally { await browser.close(); await h.close(); }
});

test.each([
 { workspace: false, dynamic: false },
 { workspace: true, dynamic: true },
])('leaves the original owner in charge for $workspace workspace marker and $dynamic authored script', async ({ workspace, dynamic }) => {
 const h = await renderHarness(root => archiveFixture(root, workspace, dynamic));
 const browser = await chromium.launch();
 try {
  const record = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop' });
  expect(record.status).toBe('ready');
  if (!record.previewUrl) throw new Error('Missing frame URL');
  const page = await browser.newPage();
  await page.goto(record.previewUrl);
  const toggle = page.locator(selector);
  await toggle.click();
  expect(await page.locator('aside').isVisible()).toBe(true);
  expect(await toggle.getAttribute('aria-expanded')).toBeNull();
  expect(await toggle.getAttribute('data-clicks')).toBe(dynamic ? '1' : null);
 } finally { await browser.close(); await h.close(); }
});
