import { createHash } from 'node:crypto';
import type { Locator } from '@playwright/test';
import sharp from 'sharp';
import { iconMarkup, iconStyle, iconThemes } from '../fixtures/svg-capture.js';
import { pickCommentTarget } from '../ui/comment-target.js';
import { wheelDeltaForZoom } from '../ui/wheel-zoom.js';
import { canvasUrl, saveCommentLocally } from './agent-delivery-steps.js';
import { bounds, camera } from './artboard-camera-fixture.js';
import { threadSchema } from './comments.js';
import { expect, fileChange, test } from './fixture.js';
import { applySchema, captureSchema } from './schemas.js';

test.use({ deviceScaleFactor: 2 });

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function sample(bytes: Uint8Array, scale: number) {
  const { data, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const x = Math.floor(info.width / 2), y = Math.floor(info.height / 2);
  return ([[0, 0], [-7, -9], [-20, -16]] as const).map(([dx, dy]) => {
    const offset = ((y + dy * scale) * info.width + x + dx * scale) * 4;
    return [...data.subarray(offset, offset + 4)];
  });
}

async function save(form: Locator, body: string) {
  await form.getByRole('textbox').fill(body);
  const saved = form.page().waitForResponse(response => response.url().endsWith('/design_create_comment') && response.request().method() === 'POST');
  await saveCommentLocally(form.page(), form);
  const response = await saved;
  expect(response.ok(), await response.text()).toBe(true);
  return threadSchema.parse((await response.json()).data);
}

async function imageBytes(image: Locator) {
  await expect(image).toBeVisible();
  return Buffer.from(await image.evaluate(async node => {
    if (!(node instanceof HTMLImageElement)) throw new Error('Missing comment PNG');
    const response = await fetch(node.currentSrc || node.src);
    if (!response.ok) throw new Error('Comment PNG is unavailable');
    return Array.from(new Uint8Array(await response.arrayBuffer()));
  }));
}

for (const [theme, { ink, surface }] of Object.entries(iconThemes)) {
  test(`saves region and element captures of the ${theme} SVG icon`, async ({ design, page }, info) => {
    const changes = await Promise.all([
      fileChange(design.projectRoot, 'src/landing.html', source => source.replace('</head>', `${iconStyle}
        <style>.fixture-button.fixture-button { top: 160px; left: 200px }</style>
        </head>`).replace('</body>', `${iconMarkup}</body>`)),
      ...(theme === 'dark' ? [fileChange(design.projectRoot, 'canvases/landing/pages/main/artboards/desktop/artboard.json',
        source => source.replace('"theme": "light"', '"theme": "dark"'))] : []),
    ]);
    await design.client.operation('design_apply_changes', {
      workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision,
      operationId: 'svg-comment-fixture', changeScope: { kind: 'project' }, changes,
    }, applySchema);
    await page.goto(canvasUrl(design));
    const layer = page.locator('article.artboard.active [data-preview-layer="current"]:not([data-preview-entering])');
    const iframe = layer.locator('iframe');
    const frame = iframe.contentFrame();
    const button = frame.getByRole('button', { name: 'Expand design' });
    const workspace = page.locator('.workspace');
    await expect(workspace).not.toHaveAttribute('data-canvas-opening');
    await expect(button).toBeVisible();
    await expect(frame.locator('html')).toHaveAttribute('data-theme', theme);
    const area = await bounds(workspace);
    await workspace.dispatchEvent('wheel', { ctrlKey: true, deltaY: wheelDeltaForZoom((await camera(page)).zoom, 1),
      clientX: area.x + area.width / 2, clientY: area.y + area.height / 2 });
    await expect.poll(async () => (await camera(page)).zoom).toBeCloseTo(1, 4);
    await expect(layer).toHaveCSS('opacity', '1');
    await expect(layer).toHaveCSS('mix-blend-mode', 'normal');
    await expect(page.locator('article.artboard.active [data-preview-layer="outgoing"]')).toHaveCount(0);
    await layer.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const box = await button.boundingBox();
    if (!box) throw new Error('Missing fixture button geometry');
    const live = await button.screenshot();
    const replays: string[] = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname.endsWith('/design_screenshot_region')) replays.push(request.url());
    });
    await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
    await page.mouse.move(box.x - 3, box.y - 3);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width + 3, box.y + box.height + 3, { steps: 5 });
    await page.mouse.up();
    const form = page.locator('.canvas-comment-composer');
    const png = await imageBytes(form.getByAltText('region.png'));
    expect(replays).toEqual([]);
    const { format, width, height } = await sharp(png).metadata();
    expect(format).toBe('png');
    expect(Math.abs(width - 108)).toBeLessThanOrEqual(2);
    expect(Math.abs(height - 92)).toBeLessThanOrEqual(2);

    const thread = await save(form, `Keep the ${theme} region colors`);
    const attachment = thread.messages[0]?.attachments?.find(image => image.fileName === 'region.png');
    if (!attachment) throw new Error('Missing saved region attachment');
    const savedPng = await design.client.resource(attachment.url);
    expect(sha256(savedPng)).toBe(attachment.sha256);
    expect(sha256(savedPng)).toBe(sha256(png));
    const pixels = { live: await sample(live, 2), region: await sample(savedPng, 2) };
    const expected = [[...ink, 255], [...ink, 255], [...surface, 255]];
    expect(pixels.region).toEqual(expected);
    // The live frame passes through Chromium's zoom compositor before screenshotting.
    const channels = expected.flat();
    const errors = pixels.live.flat().map((value, index) => Math.abs(value - (channels[index] ?? Infinity)));
    expect(Math.max(...errors)).toBeLessThanOrEqual(1);

    await pickCommentTarget(page, button);
    await form.getByRole('button', { name: 'Новый комментарий' }).click();
    await form.getByRole('checkbox', { name: 'Сохранить снимок области' }).check();
    const nodeComment = await save(form, `Keep the ${theme} element colors`);
    expect(nodeComment.target).toMatchObject({ kind: 'node', nodeId: 'fixture-expand' });
    const original = await design.client.operation('design_screenshot_comment', {
      workingCopyId: design.workingCopyId, threadId: nodeComment.id, mode: 'original',
    }, captureSchema);
    expect(original.mode).toBe('scenario-replay');
    const elementPng = await design.client.resource(original.resource.url);
    expect(`sha256:${sha256(elementPng)}`).toBe(original.sha256);
    const element = await sample(elementPng, original.scale);
    expect(element).toEqual(expected);
    await info.attach('region.png', { body: Buffer.from(savedPng), contentType: 'image/png' });
    await info.attach('element.png', { body: Buffer.from(elementPng), contentType: 'image/png' });
    await info.attach('svg-pixels', { body: JSON.stringify({ ...pixels, element }), contentType: 'application/json' });
  });
}

const reactionInk = { dark: [233, 163, 137], light: [164, 72, 42] } as const;

function expectPaintedEyes(data: Buffer, { width, height }: { width: number; height: number },
  emoji: { left: number; right: number; top: number; bottom: number }) {
  const leftEye = { pupil: 0, white: 0 };
  const rightEye = { pupil: 0, white: 0 };
  const middle = emoji.left + emoji.right;
  for (let y = Math.max(0, Math.floor(2 * emoji.top)); y < Math.min(height, Math.ceil(2 * emoji.bottom)); y++) {
    for (let x = Math.max(0, Math.floor(2 * (emoji.left - 2))); x < Math.min(width, Math.ceil(2 * (emoji.right + 2))); x++) {
      const eye = x < middle ? leftEye : rightEye;
      const offset = (y * width + x) * 3;
      const rgb = data.subarray(offset, offset + 3);
      if (rgb.every(channel => channel < 45)) eye.pupil++;
      if (rgb.every(channel => channel > 232)) eye.white++;
    }
  }
  for (const [index, eye] of [leftEye, rightEye].entries()) {
    expect(eye.pupil, `emoji eye ${index + 1} has a painted pupil on the count's row`).toBeGreaterThanOrEqual(2);
    expect(eye.white, `emoji eye ${index + 1} has a light outline on the count's row`).toBeGreaterThanOrEqual(5);
  }
}

for (const theme of ['dark', 'light'] as const) {
  test(`keeps the ${theme} emoji reaction on one line in the comment thumbnail`, async ({ design, page }, info) => {
    const ink = reactionInk[theme];
    const changes = await Promise.all([
      fileChange(design.projectRoot, 'src/landing.html', source => source.replace('</head>', `<style>
        #reaction-card { position: fixed; top: 160px; left: 200px; width: 82px; height: 68px; padding: 12px;
          background: var(--hd-semantic-color-card-background); }
        #reaction-card button { position: relative; display: inline-flex; font: 15px/1.4 Arial, sans-serif;
          padding: 4px 8px; border: 0; border-radius: 999px; background: var(--hd-semantic-color-panel-strong);
          color: rgb(${ink.join(' ')}); }
        #reaction-card button::after { content: ""; position: absolute; inset: 0; pointer-events: none; }
        #reaction-card .reaction-label { display: contents; }
        </style></head>`).replace('</body>', `<div id="reaction-card">
          <button type="button" aria-label="Eyes reaction, 1"><span class="reaction-label">👀 1</span></button>
        </div></body>`)),
      ...(theme === 'dark' ? [fileChange(design.projectRoot, 'canvases/landing/pages/main/artboards/desktop/artboard.json',
        source => source.replace('"theme": "light"', '"theme": "dark"'))] : []),
    ]);
    await design.client.operation('design_apply_changes', {
      workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision,
      operationId: 'reaction-comment-fixture', changeScope: { kind: 'project' }, changes,
    }, applySchema);
    await page.addInitScript(value => localStorage.setItem('helpra-design-ui-theme', value), theme);
    await page.goto(canvasUrl(design));
    const iframe = page.locator('article.artboard.active [data-preview-layer="current"]:not([data-preview-entering]) iframe');
    const frame = iframe.contentFrame();
    const card = frame.locator('#reaction-card');
    const button = card.getByRole('button');
    const workspace = page.locator('.workspace');
    await expect(workspace).not.toHaveAttribute('data-canvas-opening');
    await expect(button).toBeVisible();
    await expect(frame.locator('html')).toHaveAttribute('data-theme', theme);
    // Fractional preview zoom changes the glyph metrics used by the live iframe.
    const zoom = 0.75;
    const area = await bounds(workspace);
    await workspace.dispatchEvent('wheel', { ctrlKey: true, deltaY: wheelDeltaForZoom((await camera(page)).zoom, zoom),
      clientX: area.x + area.width / 2, clientY: area.y + area.height / 2 });
    await expect(iframe).toHaveCSS('zoom', String(zoom));
    const expected = await button.evaluate(node => {
      const text = node.querySelector('.reaction-label')?.firstChild;
      if (!(text instanceof Text) || !node.parentElement) throw new Error('Missing reaction fixture');
      const card = node.parentElement.getBoundingClientRect();
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, 2);
      const emoji = range.getBoundingClientRect();
      range.setStart(text, 3);
      range.setEnd(text, 4);
      const count = range.getBoundingClientRect();
      return {
        emoji: { left: emoji.left - card.x, right: emoji.right - card.x,
          top: Math.max(emoji.top, count.top) - card.y, bottom: Math.min(emoji.bottom, count.bottom) - card.y },
        countLeft: count.left - card.x, countBottom: count.bottom - card.y,
      };
    });
    expect(expected.countLeft).toBeGreaterThan(expected.emoji.right);

    const preview = await bounds(iframe);
    const box = await card.evaluate(node => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x, y, width, height };
    });
    const replayRequests: string[] = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname.endsWith('/design_screenshot_region')) replayRequests.push(request.url());
    });
    await page.getByRole('button', { name: 'Оставить комментарий', exact: true }).click();
    await page.mouse.move(preview.x + box.x * zoom, preview.y + box.y * zoom);
    await page.mouse.down();
    await page.mouse.move(preview.x + (box.x + box.width) * zoom, preview.y + (box.y + box.height) * zoom, { steps: 5 });
    await page.mouse.up();
    const thumbnail = page.locator('.canvas-comment-composer').getByAltText('region.png');
    const png = await imageBytes(thumbnail);
    expect(replayRequests).toEqual([]);
    await thumbnail.screenshot({ path: info.outputPath('comment-preview.png') });
    await info.attach('region.png', { body: png, contentType: 'image/png' });
    const { data, info: pixels } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const countPixels: { x: number; y: number }[] = [];
    for (let offset = 0; offset < data.length; offset += 3) {
      if (ink.every((channel, index) => Math.abs(channel - (data[offset + index] ?? Infinity)) <= 3)) {
        const pixel = offset / 3;
        countPixels.push({ x: pixel % pixels.width, y: Math.floor(pixel / pixels.width) });
      }
    }
    expect(countPixels.length, 'the count is legible in the captured PNG').toBeGreaterThan(8);
    expect(Math.min(...countPixels.map(pixel => pixel.x)), 'the count is to the right of the emoji')
      .toBeGreaterThanOrEqual(2 * (expected.countLeft - 3));
    expect(Math.max(...countPixels.map(pixel => pixel.y)), 'the count stays on the first line')
      .toBeLessThanOrEqual(2 * (expected.countBottom + 3));
    expectPaintedEyes(data, pixels, expected.emoji);
  });
}
