import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Locator, Page } from '@playwright/test';
import sharp from 'sharp';
import { fakeOrca } from '../fixtures/orca.js';
import { pickCommentTarget } from '../ui/comment-target.js';
import { canvasUrl, chooseT3, desktopBoard, openComment, openPencilComposer, requireT3, selectCommentDelivery } from './agent-delivery-steps.js';
import { beta } from '../fixtures/t3code.js';
import { threadSchema } from './comments.js';
import { expect, fileChange, test } from './fixture.js';
import { applySchema } from './schemas.js';

const orca = fakeOrca();
test.use({
  userAgent: 'Mozilla/5.0 Chromium/140 Electron/36.0',
  orcaCommand: async ({}, use) => { await use(orca.run); },
  t3Enabled: true,
  deviceScaleFactor: 2,
});
test.beforeEach(({ design }) => {
  Object.assign(orca.state, { workingCopyId: design.workingCopyId, origin: design.controlOrigin, sent: [] });
});

async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 5 });
  await page.mouse.up();
}

async function openRegion(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  const tool = page.getByRole('button', { name: 'Оставить комментарий', exact: true });
  if (await tool.getAttribute('aria-pressed') !== 'true') await tool.click();
  await drag(page, from, to);
  return page.locator('.canvas-comment-composer');
}

async function submit(page: Page, form: Locator, mode: string, text: string) {
  await form.getByRole('textbox').fill(text);
  await selectCommentDelivery(page, form, mode);
  const saved = page.waitForResponse(response => response.url().endsWith('/design_create_comment') && response.request().method() === 'POST');
  await form.getByRole('button', { name: mode, exact: true }).click();
  const response = await saved;
  expect(response.ok(), await response.text()).toBe(true);
  return threadSchema.parse((await response.json()).data);
}

async function expectDeliveredPng(body: string, fileName: string, sha256: string) {
  const files = body.split('\n').find(line => line.startsWith('Files:'));
  const pathname = files?.split('`').find(part => part.startsWith('/') && part.endsWith('-' + fileName));
  if (!pathname) throw new Error(`Missing ${fileName} path in Files`);
  const png = await readFile(pathname);
  expect(createHash('sha256').update(png).digest('hex')).toBe(sha256);
  expect((await sharp(png).metadata()).format).toBe('png');
  return png;
}

async function chooseOrcaAboveTrigger(page: Page, drawing: Locator) {
  const trigger = drawing.locator('.agent-delivery-picker > button');
  await trigger.click();
  const picker = page.locator('.agent-delivery-popover:visible');
  const gap = async () => {
    const [anchor, panel] = await Promise.all([trigger.boundingBox(), picker.boundingBox()]);
    if (!anchor || !panel) throw new Error('Missing picker or trigger geometry');
    return anchor.y - panel.y - panel.height;
  };
  await expect(picker.getByRole('radio', { name: /^T3 Code · / }).first()).toBeVisible();
  await expect.poll(gap).toBeCloseTo(12, 0);
  const before = await picker.boundingBox();
  await picker.getByRole('searchbox').fill('Demo agent');
  const option = picker.getByRole('radio', { name: 'Orca · Demo agent' });
  await expect(picker.getByRole('radio')).toHaveCount(1);
  await expect.poll(gap).toBeCloseTo(12, 0);
  const after = await picker.boundingBox();
  expect(before && after && after.height < before.height).toBe(true);

  const trace = await picker.evaluateHandle(panel => {
    const tops: number[] = [];
    const sample = () => tops.push(panel.getBoundingClientRect().top);
    let frame: number;
    const tick = () => {
      sample();
      frame = requestAnimationFrame(tick);
    };
    document.addEventListener('pointerdown', event => {
      if (!(event.target instanceof Element) || !panel.contains(event.target) || !event.target.closest('[role="radio"]')) return;
      tick();
      document.addEventListener('pointerup', () => {
        cancelAnimationFrame(frame);
        sample();
      }, { capture: true, once: true });
    }, { capture: true, signal: AbortSignal.timeout(5000) });
    return tops;
  });
  await expect(picker).toHaveCSS('border-top-width', '0px');
  try {
    const agent = await option.boundingBox();
    if (!agent) throw new Error('Missing Orca option bounds');
    await page.mouse.move(agent.x + agent.width / 2, agent.y + agent.height / 2);
    await page.mouse.down();
    let settledGap: number;
    try {
      await picker.evaluate(async () => {
        for (let frame = 0; frame < 10; frame++) await new Promise(requestAnimationFrame);
      });
      settledGap = await gap();
      expect(settledGap).toBeCloseTo(12, 0);
    } finally {
      await page.mouse.up();
    }
    const tops = await trace.jsonValue();
    expect(tops.length).toBeGreaterThanOrEqual(10);
    const topDrift = Math.max(...tops) - Math.min(...tops);
    expect(topDrift).toBeLessThan(0.5);
    await expect(trigger).toHaveAttribute('data-tooltip', /^Orca · /);
    return { before, after, settledGap, topDrift, samples: tops.length };
  } finally {
    await trace.dispose();
  }
}

test('captures an open popover in region and drawing attachments and delivers the PNGs', async ({ design, page }, info) => {
  const change = await fileChange(design.projectRoot, 'src/landing.html', source => source.replace('</body>', `
    <button style="position:fixed;left:40px;top:96px;z-index:5" popovertarget="fixture-popover">Open evidence popover</button>
    <div id="fixture-popover" popover="manual" style="position:fixed;inset:150px auto auto 140px;margin:0;padding:0;border:0;width:260px;height:150px;background:rgb(17,231,91)">
      <input aria-label="Evidence text" style="position:absolute;left:100px;top:50px;width:112px;height:40px;font:bold 28px monospace;color:rgb(238,17,171);background:transparent;border:0">
    </div>
    </body>`));
  await design.client.operation('design_apply_changes', {
    workingCopyId: design.workingCopyId, expectedRevision: design.contentRevision,
    operationId: 'interactive-attachment-fixture', changeScope: { kind: 'project' }, changes: [change],
  }, applySchema);
  await page.goto(canvasUrl(design));
  const iframe = page.locator(`article[data-artboard-id="${desktopBoard}"] [data-preview-layer="current"]:not([data-preview-entering]) iframe`);
  const frame = iframe.contentFrame();
  await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
  await page.getByRole('button', { name: 'Просмотр', exact: true }).click();
  const popover = frame.locator('#fixture-popover');
  await expect(popover).toBeHidden();
  await expect(async () => {
    if (!await popover.isVisible()) await frame.getByRole('button', { name: 'Open evidence popover' }).click();
    await expect(popover).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 8000 });
  await popover.getByRole('textbox', { name: 'Evidence text' }).fill('LIVE');
  await frame.locator('html').evaluate(() => scrollTo(0, 80));
  await expect.poll(() => frame.locator('html').evaluate(() => scrollY)).toBe(80);
  await page.getByRole('button', { name: 'Просмотр', exact: true }).click();

  async function selection(offset: number) {
    const panel = await popover.boundingBox();
    if (!panel) throw new Error('Missing preview geometry');
    const zoom = panel.width / 260;
    const from = { x: panel.x + offset * zoom, y: panel.y + 20 * zoom };
    return { from, to: { x: from.x + 120 * zoom, y: from.y + 80 * zoom } };
  }
  for (const [index, mode] of ['Отправить', 'В пул', 'Сохранить', 'В очередь'].entries()) {
    const { from, to } = await selection(15 + index * 30);
    const form = await openRegion(page, from, to);
    const thumbnail = form.getByAltText('region.png');
    await expect(thumbnail, mode).toBeVisible();
    await expect.poll(() => thumbnail.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThanOrEqual(236);
    const [preview, field] = await Promise.all([thumbnail.boundingBox(), form.getByRole('textbox').boundingBox()]);
    expect(preview && field && preview.y + preview.height < field.y).toBe(true);
    if (mode === 'В очередь') {
      await selectCommentDelivery(page, form, 'Отправить');
      await chooseT3(page, form, beta);
    }
    const thread = await submit(page, form, mode, `Region evidence ${index}`);
    const discussion = page.locator('.canvas-thread-popup');
    await expect(discussion).toHaveAttribute('data-thread-id', thread.id);
    await expect(discussion.getByAltText('region.png')).toBeVisible();
    if (index === 0) {
      expect(thread.observed.scroll.y).toBe(80);
      expect(thread.target.rect?.y).toBeCloseTo(250, 0);
    }
    const images = thread.messages[0]?.attachments;
    expect(images).toMatchObject([{ fileName: 'region.png', mimeType: 'image/png' }]);
    const image = images?.[0];
    if (!image) throw new Error('Missing saved region attachment');
    if (mode === 'В пул') await page.locator('.comment-pool-segment > button').click();
    if (mode === 'Сохранить') {
      await expect.poll(() => orca.state.sent).toHaveLength(2);
      await discussion.getByRole('button', { name: 'Добавить в пул', exact: true }).click();
      await page.locator('.comment-pool-segment > button').click();
    }
    let body: string | undefined;
    if (mode === 'В очередь') {
      await expect.poll(async () => (await requireT3(design).sends()).map(item => item.id)).toEqual([beta]);
      body = (await requireT3(design).sends())[0]?.body;
    } else {
      await expect.poll(() => orca.state.sent).toHaveLength(index + 1);
      body = orca.state.sent[index];
    }
    const png = await expectDeliveredPng(body ?? '', 'region.png', image.sha256);
    const pixel = await sharp(png).extract({ left: 20, top: 20, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    expect([...pixel]).toEqual([17, 231, 91]);
    if (index === 0) {
      const rgb = await sharp(png).removeAlpha().raw().toBuffer();
      expect(rgb.includes(Buffer.from([238, 17, 171])), 'PNG shows the text typed into the popover').toBe(true);
    }
    await discussion.getByRole('button', { name: 'Закрыть комментарий' }).click();
  }

  await page.getByTestId('tool-pencil').click();
  const { from, to } = await selection(15);
  await drag(page, from, to);
  await page.getByTestId('pencil-confirm').click();
  const drawing = page.getByTestId('drawing-composer');
  await expect(drawing.getByAltText('drawing.png')).toBeVisible();
  await selectCommentDelivery(page, drawing, 'Отправить');
  const anchorMotion = await chooseOrcaAboveTrigger(page, drawing);
  await info.attach('orca-picker-anchor', { body: JSON.stringify(anchorMotion), contentType: 'application/json' });
  const thread = await submit(page, drawing, 'Отправить', 'Drawing over the open popover');
  await expect(page.locator('.canvas-thread-popup')).toHaveAttribute('data-thread-id', thread.id);
  await expect.poll(() => orca.state.sent).toHaveLength(4);
  const image = thread.messages[0]?.attachments?.[0];
  if (!image) throw new Error('Missing saved drawing attachment');
  const png = await expectDeliveredPng(orca.state.sent[3] ?? '', 'drawing.png', image.sha256);
  const pixels = await sharp(png).removeAlpha().raw().toBuffer();
  let green = 0, copper = 0;
  for (let offset = 0; offset < pixels.length; offset += 3) {
    if (pixels[offset] === 17 && pixels[offset + 1] === 231 && pixels[offset + 2] === 91) green++;
    if ((pixels[offset] ?? 0) - (pixels[offset + 1] ?? 0) > 24 && (pixels[offset + 1] ?? 0) - (pixels[offset + 2] ?? 0) > 10) copper++;
  }
  expect(green).toBeGreaterThan(1000);
  expect(copper).toBeGreaterThan(40);
});

test('keeps the open drawing picker inside a 320 × 256 viewport', async ({ design, page }, info) => {
  await page.goto(canvasUrl(design));
  const drawing = await openPencilComposer(page);
  const trigger = drawing.locator('.agent-delivery-picker > button');
  await trigger.click();
  const picker = page.getByTestId('agent-target-picker');
  await expect(picker.getByRole('radio', { name: /^T3 Code · / }).first()).toBeVisible();
  const bounds = () => trigger.evaluate(button => {
    const panel = document.getElementById(button.getAttribute('aria-controls') ?? '');
    if (!panel) throw new Error('Missing picker');
    const { top, bottom, left, right } = panel.getBoundingClientRect();
    const triggerTop = button.getBoundingClientRect().top;
    return { top, bottom, left, right, triggerTop, gap: triggerTop - bottom };
  });
  await expect.poll(async () => (await bounds()).gap).toBe(12);

  await page.setViewportSize({ width: 320, height: 256 });
  await expect(picker).toBeVisible();
  await expect.poll(async () => (await bounds()).triggerTop).toBeGreaterThan(256);
  await expect.poll(async () => (await bounds()).bottom).toBeLessThanOrEqual(248);
  const small = await bounds();
  expect(small.top).toBeGreaterThanOrEqual(8);
  expect(small.left).toBeGreaterThanOrEqual(8);
  expect(small.right).toBeLessThanOrEqual(312);

  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect.poll(async () => (await bounds()).gap).toBe(12);
  await info.attach('orca-picker-small-viewport', {
    body: JSON.stringify({ small, restored: await bounds() }),
    contentType: 'application/json',
  });
});

test('opens the draft crop and lets it be removed without dropping picked and pasted photos', async ({ design, page }) => {
  await page.goto(canvasUrl(design));
  const frame = page.frameLocator('article.artboard.active iframe');
  const hero = frame.locator('h1');
  await expect(hero).toBeVisible();
  const bounds = await hero.boundingBox();
  if (!bounds) throw new Error('Missing title geometry');
  const form = await openRegion(page, { x: bounds.x + 10, y: bounds.y + 10 }, { x: bounds.x + 180, y: bounds.y + 60 });
  await form.getByRole('button', { name: 'Открыть вложение region.png' }).click();
  const lightbox = page.getByRole('dialog', { name: 'region.png' });
  await expect(lightbox.getByAltText('region.png')).toBeVisible();
  await lightbox.getByRole('button', { name: 'Закрыть просмотр' }).press('Escape');
  await expect(lightbox).toBeHidden();
  await expect(form.getByAltText('region.png')).toBeVisible();

  const picked = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#cc3344' } }).png().toBuffer();
  const pasted = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#4455cc' } }).png().toBuffer();
  await form.locator('input[type=file]').setInputFiles({ name: 'picked.png', mimeType: 'image/png', buffer: picked });
  await form.getByRole('textbox').evaluate((textbox, bytes) => {
    const clipboard = new DataTransfer();
    clipboard.items.add(new File([Uint8Array.from(bytes)], 'pasted.png', { type: 'image/png' }));
    textbox.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: clipboard }));
  }, [...pasted]);
  await expect(form.getByTestId('review-attachment-drafts').locator('img')).toHaveCount(3);
  await form.getByRole('button', { name: 'Удалить вложение region.png' }).click();
  await expect(form.getByAltText('region.png')).toHaveCount(0);
  const thread = await submit(page, form, 'Сохранить', 'Keep the other two photos');
  expect(thread.messages[0]?.attachments?.map(image => image.fileName)).toEqual(['picked.png', 'pasted.png']);
  expect(orca.state.sent).toHaveLength(0);
});

for (const stage of ['inline image', 'composited preview'] as const) {
  test(`cancelling a pending ${stage} decode cleans the image and frees the frame for the next region`, async ({ design, page }) => {
    await page.goto(canvasUrl(design));
    await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
    const frame = page.frameLocator('article.artboard.active [data-preview-layer="current"] iframe');
    const hero = frame.locator('h1');
    await expect(hero).toBeVisible();
    const bounds = await hero.boundingBox();
    if (!bounds) throw new Error('Missing title geometry');
    const asset = await frame.locator('html').evaluate((root, stage) => {
      const decode = HTMLImageElement.prototype.decode;
      const asset = stage === 'inline image' ? URL.createObjectURL(new Blob(
        ['<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'], { type: 'image/svg+xml' },
      )) : undefined;
      if (asset) {
        const image = new Image(1, 1);
        image.src = asset;
        document.body.append(image);
      }
      let held = false;
      HTMLImageElement.prototype.decode = function () {
        const target = asset
          ? !this.isConnected && this.src === asset
          : this.src.startsWith('data:image/svg+xml;charset=utf-8,');
        if (held || !target) return decode.call(this);
        held = true;
        Object.defineProperty(root, 'heldCaptureImage', { value: this });
        this.onload = () => {};
        this.onerror = () => {};
        performance.mark('held-capture-decode');
        return new Promise<void>(resolve => {
          addEventListener('resume-capture-decode', () => resolve(), { once: true });
        });
      };
      return asset;
    }, stage);
    const from = { x: bounds.x + 10, y: bounds.y + 10 };
    const to = { x: bounds.x + 180, y: bounds.y + 60 };
    const form = await openRegion(page, from, to);
    try {
      await expect.poll(() => frame.locator('html').evaluate(() => performance.getEntriesByName('held-capture-decode').length)).toBe(1);
      await page.keyboard.press('Escape');
      await expect(form).toHaveCount(0);
      await expect.poll(() => frame.locator('html').evaluate(root => {
        const image = (root as HTMLElement & { heldCaptureImage?: HTMLImageElement }).heldCaptureImage;
        return Boolean(image && !image.hasAttribute('src') && !image.onload && !image.onerror);
      })).toBe(true);
      await openRegion(page, from, to);
      await expect(form.getByAltText('region.png')).toBeVisible();
    } finally {
      await frame.locator('html').evaluate((_, asset) => {
        window.dispatchEvent(new Event('resume-capture-decode'));
        if (asset) URL.revokeObjectURL(asset);
      }, asset);
    }
  });
}

test('point comments on an authored control and a 1×1 fallback omit the region attachment', async ({ design, page }) => {
  await page.goto(canvasUrl(design));
  const form = await openComment(page);
  await expect(form.getByTestId('review-attachment-drafts')).toHaveCount(0);
  const thread = await submit(page, form, 'Отправить', 'Point comment');
  expect(thread.messages[0]?.attachments ?? []).toHaveLength(0);
  await expect.poll(() => orca.state.sent).toHaveLength(1);
  expect(orca.state.sent[0]).not.toContain('region.png');

  const eyebrow = page.frameLocator('article.artboard.active iframe').getByText('Work, with clarity', { exact: true });
  await pickCommentTarget(page, eyebrow);
  await expect(form.getByTestId('review-attachment-drafts')).toHaveCount(0);
  const point = await submit(page, form, 'Сохранить', 'Point without an authored anchor');
  expect(point.target).toMatchObject({ kind: 'region', rect: { width: 1, height: 1 } });
  expect(point.messages[0]?.attachments ?? []).toHaveLength(0);
});
