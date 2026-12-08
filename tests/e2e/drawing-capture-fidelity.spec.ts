import { createHash } from 'node:crypto';
import type { Locator, Page, TestInfo } from '@playwright/test';
import sharp from 'sharp';
import { externalEditorFixture, fixtureEmail } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { drawingCrop } from '../../src/review/drawing-crop.js';
import { canvasUrl, desktopBoard } from './agent-delivery-steps.js';
import { threadSchema } from './comments.js';
import { expect, fileChange, test, type DesignScenario } from './fixture.js';
import { applySchema } from './schemas.js';

test.use({ deviceScaleFactor: 2 });

const themes = {
  dark: { panel: [35, 35, 35], track: [66, 66, 66], copper: [207, 137, 104], gray: [129, 127, 124], stroke: [224, 138, 102] },
  light: { panel: [247, 245, 241], track: [220, 215, 207], copper: [175, 90, 57], gray: [137, 133, 128], stroke: [211, 116, 81] },
};
const cssColor = (rgb: number[]) => `rgb(${rgb.join(' ')})`;
const limitsStyles = (theme: keyof typeof themes, useGrayImage: boolean) => `
  @property --quota-fill { syntax: '<color>'; inherits: false; initial-value: ${cssColor(themes[theme].copper)}; }
  .quota-scope { container: quota / inline-size; width: 360px; }
  :root {
    --limits-label: var(--hd-foundation-font-size-label);
    --limits-ink: var(--hd-semantic-color-text);
    --limits-gutter: 16px;
  }
  ${Object.entries(themes).map(([theme, colors]) => `[data-theme="${theme}"] {
    --limits-panel: ${cssColor(colors.panel)};
    --limits-track: ${cssColor(colors.track)};
    --limits-copper: ${cssColor(colors.copper)};
    --limits-gray: ${cssColor(colors.gray)};
  }`).join('\n')}
  #limits-trigger { position: fixed; top: 425px; left: 290px; z-index: 2; anchor-name: --limits-trigger; }
  #limits {
    position: fixed; position-anchor: --limits-trigger; inset: auto;
    inset-block-end: calc(anchor(top) + 8px); inset-inline-start: anchor(left);
    box-sizing: border-box; inline-size: min(320px, 100vw - 32px);
    max-block-size: calc(anchor(top) - 16px); overflow: auto;
    margin: 0; padding: var(--limits-gutter); border: 0; border-radius: 12px;
    background: var(--limits-panel); color: var(--limits-ink);
    font: 500 13px/1.45 var(--hd-foundation-font-ui);
  }
  #limits:popover-open, .limit { display: grid; gap: 4px; }
  #limits:popover-open { gap: 12px; }
  #limits h2 { font-size: 15px; margin: 0; }
  .summary { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; font-size: var(--limits-label); }
  .summary > :last-child { white-space: nowrap; }
  .near { color: var(--limits-copper); }
  .limit progress {
    --quota-fill: blue;
    appearance: none; inline-size: 100%; block-size: 4px; overflow: hidden;
    border: 0; border-radius: 8px; background: var(--limits-track);
  }
  @container quota (inline-size >= 340px) {
    @scope (#limits-trigger + #limits) {
      :scope progress::-webkit-progress-bar { background: var(--limits-track); }
      :scope progress::-webkit-progress-value { border-radius: 8px; background: var(--quota-fill); }
      :scope .limit:not(:has(.near)) progress::-webkit-progress-value {
        ${useGrayImage ? '--quota-fill: red; background-image: var(--gray-image);' : '--quota-fill: var(--limits-gray);'}
      }
    }
    @scope (.quota-scope) {
      :scope progress::-webkit-progress-value { background: blue; }
    }
  }
  @container quota (inline-size < 340px) {
    progress::-webkit-progress-value { background: green !important; }
  }
  .flex-proof { display: flex; }
  .flex-proof div { width: 40px; height: 72px; background: rgb(34 103 175); }
  .font-proof { margin: 0; font: 500 22px/1.2 Inter, monospace; }
  .font-fallback { font-family: monospace; }
`;
const limitsMarkup = `
  <div class="quota-scope"><button id="limits-trigger" popovertarget="limits">Open provider limits</button>
  <section id="limits" popover>
    <h2>Лимиты провайдеров</h2>
    <div class="limit">
      <div class="summary"><span>5-часовое окно</span><span class="near">Осталось 14%</span></div>
      <progress max="100" value="14"></progress>
      <small>Сброс через 2 ч 14 мин</small>
    </div>
    <div class="limit">
      <div class="summary"><span>Недельное окно</span><span>Осталось 62%</span></div>
      <progress max="100" value="62"></progress>
      <small>Сброс через 3 д 6 ч</small>
    </div>
    <!-- additional evidence -->
  </section></div>
`;

async function limitsChanges(root: string, theme: keyof typeof themes, evidence = '', useGrayImage = false) {
  return [
    await fileChange(root, 'src/landing.html', source => source
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '')
      .replace('</head>', `
        <link rel="stylesheet" href="./capture-layers.css">
        <link rel="stylesheet" href="./capture-entry.css">
        <link rel="stylesheet" href="./capture-override.css">
        ${useGrayImage ? '<link rel="stylesheet" href="./capture-solid-icon.css">' : ''}
      </head>`)
      .replace('</body>', limitsMarkup.replace('<!-- additional evidence -->', evidence) + '</body>')),
    { path: 'src/capture-layers.css', expectedHash: null, content: '@layer override, quota;' },
    { path: 'src/capture-entry.css', expectedHash: null,
      content: '@import "./quota/capture-limits.css" layer(quota) supports(display: grid) screen and (min-width: 700px);' },
    { path: 'src/capture-override.css', expectedHash: null,
      content: '@layer override { progress::-webkit-progress-value { background: red; } }' },
    { path: 'src/quota/capture-limits.css', expectedHash: null, content: limitsStyles(theme, useGrayImage) },
    ...(useGrayImage ? [{ path: 'src/capture-solid-icon.css', expectedHash: null,
      content: '#solid-glyph .paint { fill: rgb(67 161 219) }' }] : []),
    ...(theme === 'light' ? [] : [await fileChange(root, 'canvases/landing/pages/main/artboards/desktop/artboard.json',
      source => source.replace('"theme": "light"', '"theme": "dark"'))]),
  ];
}

async function installLimits(design: DesignScenario, theme: keyof typeof themes, evidence = '') {
  await design.client.operation('design_apply_changes', {
    workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision,
    operationId: 'drawing-provider-limits', changeScope: { kind: 'project' },
    changes: await limitsChanges(design.projectRoot, theme, evidence),
  }, applySchema);
}

type Point = { x: number; y: number };
type Bounds = Point & { width: number; height: number };
type Pixels = { data: Buffer; info: { width: number; height: number } };
const scale = 2;

async function readPixels(png: Buffer, region?: { left: number; top: number; width: number; height: number }): Promise<Pixels> {
  const image = sharp(png);
  return (region ? image.extract(region) : image).removeAlpha().raw().toBuffer({ resolveWithObject: true });
}

function pixel(image: Pixels, x: number, y: number) {
  const offset = (Math.round(y) * image.info.width + Math.round(x)) * 3;
  return [...image.data.subarray(offset, offset + 3)];
}

async function panelGeometry(panel: Locator) {
  return panel.evaluate(element => {
    const panel = element.getBoundingClientRect();
    const text = [...element.querySelectorAll('.summary > span')].map(span => {
      const range = document.createRange();
      range.selectNodeContents(span);
      const rect = range.getBoundingClientRect();
      return { x: rect.x - panel.x, y: rect.y - panel.y, width: rect.width, height: rect.height, lines: range.getClientRects().length };
    });
    const bars = [...element.querySelectorAll('progress')].map(bar => {
      const rect = bar.getBoundingClientRect();
      return { x: rect.x - panel.x, y: rect.y - panel.y, width: rect.width, height: rect.height };
    });
    return { panel: { x: panel.x, y: panel.y, width: panel.width, height: panel.height }, text, bars };
  });
}

async function drawLine(page: Page, from: Point, to: Point) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 5 });
  await page.mouse.up();
}

async function drawPanelBounds(page: Page, box: Bounds, zoom: number) {
  await page.getByTestId('pencil-line').click();
  const start = { x: box.x - 8 * zoom, y: box.y - 8 * zoom };
  await drawLine(page, start, { x: box.x + 20 * zoom, y: start.y });
  await drawLine(page, { x: box.x + box.width - 20 * zoom, y: box.y + box.height + 8 * zoom },
    { x: box.x + box.width + 8 * zoom, y: box.y + box.height + 8 * zoom });
}

async function openLimits(page: Page, zoom: number) {
  const board = page.locator(`article[data-artboard-id="${desktopBoard}"]`);
  const iframe = board.locator('iframe').first();
  const frame = iframe.contentFrame();
  await expect(frame.getByRole('button', { name: 'Open provider limits' })).toBeVisible();
  await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
  await page.getByRole('button', { name: 'Zoom', exact: true }).click();
  await page.getByRole('button', { name: `${zoom * 100}%`, exact: true }).click();
  const play = page.getByRole('button', { name: 'Play', exact: true });
  await play.click();
  const popover = frame.locator('#limits:popover-open');
  await expect(popover).toHaveCount(0);
  const paper = await iframe.boundingBox();
  if (!paper) throw new Error('Missing preview bounds');
  const toScreen = ({ x, y, width, height }: Bounds): Bounds =>
    ({ x: paper.x + x * zoom, y: paper.y + y * zoom, width: width * zoom, height: height * zoom });
  const trigger = toScreen(await frame.getByRole('button', { name: 'Open provider limits' }).evaluate(button => {
    const { x, y, width, height } = button.getBoundingClientRect();
    return { x, y, width, height };
  }));
  await page.mouse.click(trigger.x + trigger.width / 2, trigger.y + trigger.height / 2);
  await expect(popover).toBeVisible();
  await popover.evaluate(async () => { await document.fonts.ready; });
  await play.click();
  return { popover, toScreen, paper, iframe };
}

async function saveDrawing(page: Page, info: TestInfo, downloadResource: (url: string) => Promise<Uint8Array>) {
  await page.getByTestId('pencil-confirm').click();
  const composer = page.getByTestId('drawing-composer');
  await expect(composer.getByAltText('drawing.png')).toBeVisible();
  const field = composer.getByRole('textbox', { name: 'Drawing comment text' });
  await field.fill('Check the provider quota labels');
  const saved = page.waitForResponse('**/api/operations/design_create_comment');
  await field.press('Enter');
  const response = await saved;
  expect(response.ok(), await response.text()).toBe(true);
  const thread = threadSchema.parse((await response.json()).data);
  const layer = thread.drawingGeometry?.layers[0];
  const attachment = thread.messages[0]?.attachments?.[0];
  if (!layer || !attachment) throw new Error('Drawing or PNG was not saved');
  expect(attachment.fileName).toBe('drawing.png');
  expect(attachment.id).toBe(thread.drawingAttachmentId);
  const capture = Buffer.from(await downloadResource(attachment.url));
  expect(createHash('sha256').update(capture).digest('hex')).toBe(attachment.sha256);
  await info.attach('saved-drawing', { body: capture, contentType: 'image/png' });
  return { capture, layer };
}

for (const theme of ['dark', 'light'] as const) {
  test(`saved drawing matches the live ${theme} provider limits popover`, async ({ page, design }, info) => {
    await installLimits(design, theme);
    await page.addInitScript(() => localStorage.setItem('helpra.ui.language', 'en'));
    await page.goto(canvasUrl(design));
    const zoom = theme === 'dark' ? 1 : 0.75;
    const { popover, toScreen, paper } = await openLimits(page, zoom);
    const geometry = await panelGeometry(popover);
    const { panel, text, bars } = geometry;
    expect(text).toHaveLength(4);
    expect(text.map(label => label.lines)).toEqual([1, 1, 1, 1]);
    expect(bars.map(bar => bar.height)).toEqual([4, 4]);
    for (const [index, bar] of bars.entries()) {
      const label = text[index * 2], remaining = text[index * 2 + 1];
      if (!label || !remaining) throw new Error('Missing quota label');
      expect(label.y).toBe(remaining.y);
      expect(remaining.x + remaining.width).toBeCloseTo(bar.x + bar.width, 1);
      expect(Math.max(label.y + label.height, remaining.y + remaining.height)).toBeLessThan(bar.y);
    }
    const box = toScreen(panel);
    expect(paper.width / 1120).toBeCloseTo(zoom, 2);
    const reference = await page.screenshot({ clip: box, animations: 'disabled' });
    await drawPanelBounds(page, box, zoom);
    await expect(popover).toBeVisible();
    await info.attach('live-popover', { body: reference, contentType: 'image/png' });
    const { capture, layer } = await saveDrawing(page, info, url => design.client.resource(url));

    const crop = drawingCrop(layer);
    const pixels = await readPixels(capture);
    expect(pixels.info.width).toBe(crop.width * scale);
    expect(pixels.info.height).toBe(crop.height * scale);
    const stroke = layer.strokes[0], from = stroke?.points[0], to = stroke?.points.at(-1);
    if (!from || !to) throw new Error('Missing saved stroke');
    expect(from.x).toBeCloseTo(panel.x - 8, 0);
    expect(from.y).toBeCloseTo(panel.y - 8, 0);
    expect(pixel(pixels, ((from.x + to.x) / 2 - crop.x) * scale, ((from.y + to.y) / 2 - crop.y) * scale)).toEqual(themes[theme].stroke);

    const size = { width: Math.round(panel.width * scale), height: Math.round(panel.height * scale) };
    const actual = await readPixels(capture, {
      left: Math.round((panel.x - crop.x) * scale), top: Math.round((panel.y - crop.y) * scale), ...size,
    });
    comparePopover(actual, await readPixels(reference), panel, bars, text, themes[theme]);
  });
}

test('the saved drawing uses embedded Inter glyphs instead of the fallback font', async ({ page, design }, info) => {
  const label = 'iiiiiiiiiiiiii';
  await installLimits(design, 'dark', `
    <p class="font-proof">${label}</p>
    <p class="font-proof font-fallback">${label}</p>
  `);
  await page.addInitScript(() => localStorage.setItem('helpra.ui.language', 'en'));
  await page.goto(canvasUrl(design));
  const { popover, toScreen } = await openLimits(page, 1);
  const { panel } = await panelGeometry(popover);
  const font = await popover.locator('.font-proof').evaluateAll(items => {
    const bounds = items[0]?.parentElement?.getBoundingClientRect();
    if (!bounds) throw new Error('Missing font sample panel');
    return items.map(item => {
      const { x, y, width, height } = item.getBoundingClientRect();
      return { x: x - bounds.x, y: y - bounds.y, width, height };
    });
  });
  await expect(popover.locator('.font-proof').first()).toHaveCSS('font-family', 'Inter, monospace');
  expect(await popover.evaluate(() => [...document.fonts].some(face => face.family === 'Inter' && face.status === 'loaded'))).toBe(true);
  const box = toScreen(panel);
  const reference = await readPixels(await page.screenshot({ clip: box }));
  await drawPanelBounds(page, box, 1);
  const { capture, layer } = await saveDrawing(page, info, url => design.client.resource(url));
  const crop = drawingCrop(layer);
  const actual = await readPixels(capture, {
    left: Math.round((panel.x - crop.x) * scale), top: Math.round((panel.y - crop.y) * scale),
    width: reference.info.width, height: reference.info.height,
  });
  const widths = (image: Pixels) => font.map(bounds => {
    const ink = inkBounds(image, bounds, themes.dark.panel);
    return ink.right - ink.left;
  });
  const [inter, fallback] = widths(reference);
  const [savedInter, savedFallback] = widths(actual);
  if (inter === undefined || fallback === undefined || savedInter === undefined || savedFallback === undefined) {
    throw new Error('Missing Inter or fallback glyphs');
  }
  expect(Math.abs(inter - fallback)).toBeGreaterThan(40);
  expect(Math.abs(savedInter - inter)).toBeLessThanOrEqual(3);
  expect(Math.abs(savedFallback - fallback)).toBeLessThanOrEqual(3);
  expect(Math.abs(savedInter - fallback)).toBeGreaterThan(40);
});

test('opaque imported styles keep layers, scoped quota images and stretched flex geometry in the PNG', async ({}, info) => {
  const fixture = await externalEditorFixture({ tls: true });
  const browser = await fixture.launchBrowser();
  try {
    const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 });
    const page = await context.newPage();
    await page.addInitScript(() => localStorage.setItem('helpra.ui.language', 'en'));
    const image = await sharp({ create: { width: 160, height: 40, channels: 3, background: 'rgb(52 142 105)' } }).png().toBuffer();
    const gray = await sharp({ create: { width: 8, height: 8, channels: 3, background: cssColor(themes.dark.gray) } }).png().toBuffer();
    const asset = '../assets/preview-flex.png';
    const sizing = 'width:auto;height:auto;margin:0;border-radius:0';
    const evidence = `
      <img id="gray-paint-source" src="../assets/preview-gray.png" alt="" hidden>
      <svg width="0" height="0" style="position:absolute"><g id="solid-glyph"><rect class="paint" width="24" height="24"/></g></svg>
      <svg id="solid-icon" width="24" height="24"><use href="#solid-glyph"/></svg>
      <div>
        <div class="flex-proof"><img src="${asset}" style="${sizing}" alt=""><div></div></div>
        <div class="flex-proof"><img srcset="${asset} 2x" style="${sizing}" alt=""><div></div></div>
      </div>
    `;
    const designer = await fixture.session('designer');
    const workingCopyId = fixture.a.workingCopyId;
    await fixture.success('design_apply_changes', {
      workingCopyId, operationId: 'scoped-drawing-fixture', expectedRevision: fixture.a.contentRevision,
      changeScope: { kind: 'project' }, changes: [
        ...await limitsChanges(fixture.a.rootPath, 'dark', evidence, true),
        { path: 'assets/preview-flex.png', expectedHash: null, content: image.toString('base64'), encoding: 'base64' },
        { path: 'assets/preview-gray.png', expectedHash: null, content: gray.toString('base64'), encoding: 'base64' },
      ],
    }, designer.headers);
    const params = new URLSearchParams({ workingCopyId, canvasId: 'canvas-landing', artboardId: desktopBoard });
    const imports: number[] = [];
    page.on('response', response => {
      if (new URL(response.url()).pathname.endsWith('/src/quota/capture-limits.css')) imports.push(response.status());
    });
    await page.goto(`${fixture.controlOrigin}/?${params}`);
    await page.getByLabel('Email', { exact: true }).fill(fixtureEmail('designer'));
    await page.getByLabel(/^(Password|Пароль)$/).fill(admin.password);
    await page.getByRole('button', { name: /^(Sign in|Войти)$/ }).click();
    const opened = await openLimits(page, 1).catch(async error => {
      await info.attach('external-workbench', { body: await page.screenshot(), contentType: 'image/png' });
      throw error;
    });
    const { popover, toScreen, iframe } = opened;
    expect(imports).toContain(200);
    await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts');
    const opacity = await popover.evaluate(() => {
      const sheet = [...document.styleSheets].find(candidate => candidate.href?.endsWith('/src/capture-solid-icon.css'));
      if (!sheet) throw new Error('Missing the plain SVG stylesheet in the opaque document');
      try { return { origin: window.origin, rules: sheet.cssRules.length }; }
      catch (error) { return { origin: window.origin, error: error instanceof DOMException ? error.name : '' }; }
    });
    expect(opacity).toEqual({ origin: 'null', error: 'SecurityError' });
    // The build verifies the PNG through the image reference. The live custom property
    // is relative to its consumer in src/quota, one directory below the document.
    await popover.locator('progress').last().evaluate(progress =>
      progress.style.setProperty('--gray-image', 'url("../../assets/preview-gray.png")'));
    await popover.locator('#gray-paint-source').evaluate(async image => {
      if (!(image instanceof HTMLImageElement)) throw new Error('Missing quota fill image');
      await image.decode();
    });
    await popover.locator('.flex-proof img').evaluateAll(nodes =>
      Promise.all(nodes.map(node => node instanceof HTMLImageElement && node.decode())));
    const { panel, bars } = await panelGeometry(popover);
    const icon = await popover.locator('#solid-icon').evaluate(element => {
      const box = element.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    });
    const rows = await popover.locator('.flex-proof').evaluateAll(elements => elements.map(row => {
      const { x, y } = row.getBoundingClientRect();
      const image = row.querySelector('img');
      const neighbor = row.querySelector('div');
      if (!image || !neighbor) throw new Error('Missing flex image or neighbor');
      return { x, y, height: image.getBoundingClientRect().height, neighborX: neighbor.getBoundingClientRect().x };
    }));
    expect(rows.map(row => [row.height, row.neighborX - row.x])).toEqual([[72, 160], [72, 80]]);
    const box = toScreen(panel);
    const live = await readPixels(await page.screenshot({ clip: box }));
    await drawPanelBounds(page, box, 1);
    const row = rows[1];
    if (!row) throw new Error('Missing the responsive image row');
    const pen = toScreen({ x: row.neighborX + 6, y: row.y + 12, width: 0, height: 0 });
    await drawLine(page, pen, { x: pen.x + 20, y: pen.y });
    const { capture, layer } = await saveDrawing(page, info, url => page.evaluate(async url => {
      const response = await fetch(url);
      if (!response.ok) throw new Error('Could not read the saved drawing');
      return [...new Uint8Array(await response.arrayBuffer())];
    }, url).then(bytes => Uint8Array.from(bytes)));
    const crop = drawingCrop(layer);
    const png = await readPixels(capture);
    const sample = (x: number, y: number) => pixel(png, (x - crop.x) * scale, (y - crop.y) * scale);
    expect(pixel(live, (icon.x - panel.x) * scale, (icon.y - panel.y) * scale)).toEqual([67, 161, 219]);
    expect(sample(icon.x, icon.y)).toEqual([67, 161, 219]);
    for (const [index, bar] of bars.entries()) {
      const color = index === 0 ? themes.dark.copper : themes.dark.gray;
      const point = { x: bar.x + 12, y: bar.y + 2 };
      expect(liveColorDistance(live, panel, point, color)).toBeLessThanOrEqual(8);
      expect(sample(panel.x + point.x, panel.y + point.y)).toEqual(color);
    }
    for (const { neighborX, y } of rows) {
      for (const [dx, color] of [[-1, [52, 142, 105]], [1, [34, 103, 175]]] as const) {
        expect(pixel(live, (neighborX + dx - panel.x) * scale, (y + 40 - panel.y) * scale)).toEqual(color);
        expect(sample(neighborX + dx, y + 40)).toEqual(color);
      }
    }
    expect(sample(row.neighborX + 16, row.y + 12)).toEqual(themes.dark.stroke);
  } finally {
    try { await browser.close(); }
    finally { await fixture.close(); }
  }
});

function liveColorDistance(live: Pixels, panel: Bounds, point: Point, color: number[]) {
  const x = Math.round(point.x * live.info.width / panel.width);
  const y = Math.round(point.y * live.info.height / panel.height);
  const rows = [-1, 0, 1].map(dy => {
    const samples = [-2, -1, 0, 1, 2].map(dx => pixel(live, x + dx, y + dy));
    const median = color.map((_, i) => samples.map(sample => sample[i] ?? 0).sort((a, b) => a - b)[2] ?? 0);
    return Math.max(...median.map((channel, i) => Math.abs(channel - (color[i] ?? 0))));
  });
  return Math.min(...rows);
}

function comparePopover(actual: Pixels, live: Pixels, panel: Bounds, bars: Bounds[], text: Bounds[], palette: typeof themes.dark) {
  const samples = [
    { x: 70, y: 8, color: palette.panel },
    ...bars.flatMap((bar, index) => [
      { x: bar.x + 12, y: bar.y + 2, color: index === 0 ? palette.copper : palette.gray },
      { x: bar.x + bar.width - 8, y: bar.y + 2, color: palette.track },
    ]),
  ];
  for (const { x, y, color } of samples) {
    // Use native interior pixels. Resizing makes the four-pixel bar blend with the panel.
    expect(liveColorDistance(live, panel, { x, y }, color), `live RGB near ${x}, ${y}`).toBeLessThanOrEqual(8);
    expect.soft(pixel(actual, x * scale, y * scale), `saved RGB at ${x}, ${y}`).toEqual(color);
  }
  let green = 0;
  for (let i = 0; i < actual.data.length; i += 3) {
    if ((actual.data[i + 1] ?? 0) - Math.max(actual.data[i] ?? 0, actual.data[i + 2] ?? 0) > 40) green++;
  }
  expect.soft(green).toBe(0);
  const sampleScale = { x: live.info.width / panel.width, y: live.info.height / panel.height };
  for (const [index, label] of text.entries()) {
    const bar = bars[Math.floor(index / 2)];
    if (!bar) throw new Error('Missing quota bar');
    const region = { x: label.x - 4, y: label.y - 1, width: label.width + 8, height: bar.y - label.y - 1 };
    const liveInk = inkBounds(live, region, palette.panel, sampleScale);
    const actualInk = inkBounds(actual, region, palette.panel);
    for (const edge of ['left', 'right', 'top', 'bottom'] as const) {
      const horizontal = edge === 'left' || edge === 'right';
      const rasterScale = horizontal ? sampleScale.x : sampleScale.y;
      // At 75%, fractional glyph advances accumulate across the label. Keep the vertical
      // comparison tight enough to detect an extra line or ink descending into the bar.
      const tolerance = rasterScale > 1.9 ? 1.5 : horizontal ? 5 : 2;
      expect.soft(Math.abs(actualInk[edge] / scale - liveInk[edge] / rasterScale),
        `label ${index + 1} ${edge} edge in artboard pixels`).toBeLessThanOrEqual(tolerance);
    }
  }
}

function inkBounds(image: Pixels, region: Bounds, background: number[], sampleScale = { x: scale, y: scale }) {
  const bounds = { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity };
  for (let y = Math.floor(region.y * sampleScale.y); y < (region.y + region.height) * sampleScale.y; y++) {
    for (let x = Math.floor(region.x * sampleScale.x); x < (region.x + region.width) * sampleScale.x; x++) {
      if (!pixel(image, x, y).some((channel, index) => Math.abs(channel - (background[index] ?? 0)) > 30)) continue;
      bounds.left = Math.min(bounds.left, x);
      bounds.right = Math.max(bounds.right, x);
      bounds.top = Math.min(bounds.top, y);
      bounds.bottom = Math.max(bounds.bottom, y);
    }
  }
  expect(Number.isFinite(bounds.left), 'label must have visible glyphs').toBe(true);
  return bounds;
}
