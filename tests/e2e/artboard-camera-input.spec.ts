import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { artboardSchema } from '../../src/contracts/project.js';
import { board } from '../ui/canvas-multiselect-browser.js';
import { wheelTick100Factor, wheelTick120Factor } from '../ui/wheel-zoom.js';
import { expect, test } from './fixture.js';
import { observeArtboardLayer } from './artboard-compositor.js';
import { aimIntoPreview, bounds, camera, cursorDrift, openPreview, settleZoom } from './artboard-camera-fixture.js';

const viewport = { width: 1360, height: 900 };

test('Ctrl and Cmd wheel keep the cursor anchored on the workspace', async ({ page, design }) => {
  await openPreview(page, design);
  const workspace = page.locator('.workspace');
  const surface = await bounds(workspace);
  const cursor = { x: 135, y: 210 };
  const pointer = { clientX: surface.x + cursor.x, clientY: surface.y + cursor.y };
  const before = await camera(page);

  const steps = [
    { event: { ctrlKey: true, deltaMode: 0, deltaY: -100 }, factor: wheelTick100Factor },
    { event: { metaKey: true, deltaMode: 1, deltaY: 3 }, factor: Math.exp(-0.089) },
  ];
  for (const { event, factor } of steps) {
    const previous = await camera(page);
    await workspace.dispatchEvent('wheel', { ...event, ...pointer });
    await expect.poll(async () => (await camera(page)).zoom).toBeCloseTo(previous.zoom * factor, 4);
    const after = await camera(page);
    expect(after.x + (cursor.x - previous.x) * after.zoom / previous.zoom).toBeCloseTo(cursor.x, 2);
    expect(after.y + (cursor.y - previous.y) * after.zoom / previous.zoom).toBeCloseTo(cursor.y, 2);
  }
  expect((await camera(page)).zoom).toBeCloseTo(before.zoom * Math.exp(0.003), 4);
});

test('wheel and captured right-button pans move the camera without remeasuring artboard labels', async ({ page, design }) => {
  await openPreview(page, design);
  const workspace = page.locator('.workspace');
  const reads = await workspace.evaluateHandle(surface => {
    const observed = { labels: 0, bounds: 0, captured: false };
    const readStyle = window.getComputedStyle;
    window.getComputedStyle = (element, pseudo) => {
      if (element.classList.contains('artboard-label')) observed.labels++;
      return readStyle.call(window, element, pseudo);
    };
    const readBounds = surface.getBoundingClientRect.bind(surface);
    surface.getBoundingClientRect = () => { observed.bounds++; return readBounds(); };
    surface.addEventListener('pointermove', event => {
      if (event instanceof PointerEvent && event.buttons === 2 && surface.hasPointerCapture(event.pointerId)) observed.captured = true;
    });
    return observed;
  });
  const before = await camera(page);
  for (let step = 0; step < 3; step++) await workspace.dispatchEvent('wheel', { deltaX: 3 });
  await expect.poll(async () => (await camera(page)).x).toBeCloseTo(before.x - 9, 3);
  const start = { x: 14, y: 140 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down({ button: 'right' });
  const first = await reads.evaluate(counts => counts.bounds);
  await page.mouse.move(start.x + 45, start.y + 30, { steps: 6 });
  expect(await reads.evaluate(counts => counts.bounds)).toBe(first);
  await page.mouse.up({ button: 'right' });
  await expect.poll(() => camera(page)).toEqual({ ...before, x: before.x - 9 + 45, y: before.y + 30 });
  expect(await reads.evaluate(counts => [counts.labels, counts.captured])).toEqual([0, true]);
});

for (const ending of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
  test(`Ctrl+V uses the applied right-pan camera after ${ending}`, async ({ page, design }) => {
    const frame = await openPreview(page, design);
    const surface = page.locator('.workspace');
    await surface.focus();
    await page.keyboard.press('Control+c');
    const area = await bounds(surface);
    const size = await frame.contentFrame().locator('html').evaluate(() => ({ w: innerWidth, h: innerHeight }));
    const before = await camera(page);
    const start = { x: 150, y: 180 }, last = { x: 240, y: 222 };
    // The last ordinary placement event predates the press (e.g. the pointer crossed a preview).
    await surface.dispatchEvent('pointermove', { clientX: 60, clientY: 138, pointerId: 1, isPrimary: true });
    await surface.evaluate((element, { start, last, ending }) => {
      const emit = (type: string, x: number, y: number, button: number, buttons: number) =>
        element.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, isPrimary: true, pointerId: 1,
          pointerType: 'mouse', clientX: x, clientY: y, button, buttons }));
      emit('pointerdown', start.x, start.y, 2, 2);
      emit('pointermove', last.x, last.y, -1, 2);
      emit(ending, ending === 'pointerup' ? last.x : 0, ending === 'pointerup' ? last.y : 0, 2, 0);
    }, { start, last, ending });
    const saved = page.waitForResponse('**/api/operations/design_duplicate_artboard');
    await page.keyboard.press('Control+v');
    const result = await saved;
    expect(result.ok()).toBe(true);
    const after = await camera(page);
    expect(after.x - before.x).toBeCloseTo(last.x - start.x, 2);
    expect(after.y - before.y).toBeCloseTo(last.y - start.y, 2);
    expect(result.request().postDataJSON().placement).toMatchObject({
      x: Math.round((last.x - area.x - after.x) / after.zoom - size.w / 2),
      y: Math.round((last.y - area.y - after.y) / after.zoom - size.h / 2),
    });
  });
}

test('spaced wheel ticks keep one live raster until the gesture settles', async ({ page, design }) => {
  const frame = await openPreview(page, design);
  await settleZoom(page, frame, 1, 0.85);
  const density = () => frame.contentFrame().locator('html').evaluate(() => devicePixelRatio);
  const initialDensity = await density();
  const workspace = page.locator('.workspace');
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 2000);
  for (const gap of [145, 240, 145]) {
    await workspace.dispatchEvent('wheel', { ctrlKey: true, deltaY: -100, clientX: 400, clientY: 300 });
    await page.clock.runFor(gap);
    expect(await density()).toBe(initialDensity);
  }
  const zoom = (await camera(page)).zoom;
  expect(zoom).toBeCloseTo(0.85 * wheelTick100Factor ** 3, 4);
  await page.clock.runFor(200);
  await expect.poll(async () => Math.abs(await density() - zoom)).toBeLessThan(0.004);
});

test('a stationary wheel cursor keeps its anchor when a delayed preview reports stale local coordinates', async ({ page, design }) => {
  const frame = await openPreview(page, design);
  await settleZoom(page, frame, 1, 0.85);
  const workspace = await bounds(page.locator('.workspace'));
  const host = await bounds(frame.locator('..'));
  const html = frame.contentFrame().locator('html');
  const size = await html.evaluate(() => ({ w: innerWidth, h: innerHeight }));
  const before = await camera(page);
  const wheel = async (clientX: number, clientY: number, screenX: number, screenY: number) => {
    const previous = await camera(page);
    await html.dispatchEvent('wheel', { ctrlKey: true, deltaY: -100, clientX, clientY, screenX, screenY });
    await expect.poll(async () => (await camera(page)).zoom).toBeGreaterThan(previous.zoom);
  };
  await aimIntoPreview(page, frame);
  const anchor = { x: host.x + 100 * host.width / size.w - workspace.x, y: host.y + 120 * host.height / size.h - workspace.y };
  await wheel(100, 120, 420, 350);
  await wheel(101, 120, 456, 350);
  const after = await camera(page);
  const drift = Math.hypot((anchor.x - before.x) * after.zoom / before.zoom + after.x - anchor.x,
    (anchor.y - before.y) * after.zoom / before.zoom + after.y - anchor.y);
  expect(drift).toBeLessThan(0.02);

  const movedHost = await bounds(frame.locator('..'));
  const moved = { x: movedHost.x + 260 * movedHost.width / size.w - workspace.x,
    y: movedHost.y + 140 * movedHost.height / size.h - workspace.y };
  await page.mouse.move(moved.x + workspace.x, moved.y + workspace.y);
  await wheel(260, 140, 420, 350);
  const next = await camera(page);
  expect(Math.hypot((moved.x - after.x) * next.zoom / after.zoom + next.x - moved.x,
    (moved.y - after.y) * next.zoom / after.zoom + next.y - moved.y)).toBeLessThan(0.02);
});

for (const interruption of ['pause', 'idle wheel series', 'delayed message', 'pan', 'preview switch', 'host pointer move'] as const) {
  test(`a fresh preview wheel recomputes its anchor after ${interruption}`, async ({ page, design }) => {
    await page.addInitScript(() => {
      if (window !== top) return;
      window.addEventListener('message', event => {
        const root = document.documentElement;
        if (root.dataset.holdWheel !== 'armed' || event.data?.type !== 'wheel') return;
        event.stopImmediatePropagation();
        root.dataset.holdWheel = 'held';
        const { data, origin, source } = event;
        window.addEventListener('release-wheel', () => {
          window.dispatchEvent(new MessageEvent('message', { data, origin, source }));
        }, { once: true });
      }, true);
    });
    const frame = await openPreview(page, design);
    await settleZoom(page, frame, 1, 0.5);
    const surface = page.locator('.workspace');
    const area = await bounds(surface);
    const html = frame.contentFrame().locator('html');
    const initialHost = await bounds(frame.locator('..'));
    const initialSize = await html.evaluate(() => ({ w: innerWidth, h: innerHeight }));
    if (interruption === 'host pointer move') await aimIntoPreview(page, frame);
    const position = { ctrlKey: true, clientX: 180, clientY: 130, screenX: 540, screenY: 440, deltaY: -100 };
    const original = await camera(page);
    if (interruption === 'pause' || interruption === 'delayed message') {
      // Hold the actual SDK message across an external camera write, preserving its original timestamp and source.
      await page.evaluate(() => { document.documentElement.dataset.holdWheel = 'armed'; });
      await html.dispatchEvent('wheel', position);
      await expect(page.locator('html')).toHaveAttribute('data-hold-wheel', 'held');
      await surface.dispatchEvent('wheel', { deltaX: -120 });
      await expect.poll(async () => (await camera(page)).x).toBeCloseTo(original.x + 120, 3);
      const panned = await camera(page);
      await page.evaluate(() => window.dispatchEvent(new Event('release-wheel')));
      expect(await camera(page)).toEqual(panned);
    } else {
      await html.dispatchEvent('wheel', { ...position, clientX: position.clientX + 160 });
      await page.waitForFunction(z => new DOMMatrix(document.querySelector<HTMLElement>('.canvas-space')?.style.transform).a > z, original.zoom);
    }
    if (interruption === 'pause' || interruption === 'idle wheel series') await page.waitForTimeout(850);
    if (interruption === 'pan') {
      const previous = await camera(page);
      await surface.dispatchEvent('wheel', { deltaX: 120 });
      await expect.poll(async () => (await camera(page)).x).toBeCloseTo(previous.x - 120, 3);
    }
    if (interruption === 'host pointer move') {
      await page.evaluate(() => window.addEventListener('pointermove', () => {
        document.documentElement.dataset.hostPointerMoved = '';
      }, { capture: true, once: true }));
      await page.mouse.move(12, 140);
      await expect(page.locator('html')).toHaveAttribute('data-host-pointer-moved', '');
    }
    const nextFrame = interruption === 'preview switch'
      ? board(page, 'artboard-landing-mobile').locator('[data-preview-layer="current"] iframe') : frame;
    const nextHtml = nextFrame.contentFrame().locator('html');
    const host = await bounds(nextFrame.locator('..'));
    const size = await nextHtml.evaluate(() => ({ w: innerWidth, h: innerHeight }));
    // A stationary physical cursor now lies at fresh local coordinates in this iframe.
    const cursorX = initialHost.x + position.clientX * initialHost.width / initialSize.w;
    const cursorY = initialHost.y + position.clientY * initialHost.height / initialSize.h;
    const local = interruption === 'preview switch' ? { clientX: 70, clientY: 85 } : {
      clientX: Math.round((cursorX - host.x) * size.w / host.width),
      clientY: Math.round((cursorY - host.y) * size.h / host.height),
    };
    const x = host.x - area.x + local.clientX * host.width / size.w;
    const y = host.y - area.y + local.clientY * host.height / size.h;
    const before = await camera(page);
    await nextHtml.dispatchEvent('wheel', { ...position, ...local });
    await expect.poll(async () => (await camera(page)).zoom).toBeGreaterThan(before.zoom);
    const after = await camera(page);
    expect(Math.hypot(after.x + (x - before.x) * after.zoom / before.zoom - x,
      after.y + (y - before.y) * after.zoom / before.zoom - y)).toBeLessThanOrEqual(0.05);
  });
}

test('a fractional-DPR preview keeps its cursor anchor through a wheel reversal', async ({ design }, info) => {
  const dpr = 1.25;
  const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-gpu', `--force-device-scale-factor=${dpr}`] });
  try {
    const page = await browser.newPage({ viewport, deviceScaleFactor: dpr });
    await page.addInitScript(() => {
      const samples: number[] = [];
      window.addEventListener('wheel', () => {
        samples.push(devicePixelRatio);
        document.documentElement.setAttribute('data-wheel-scales', samples.join(','));
      }, true);
    });
    const frame = await openPreview(page, design);
    await settleZoom(page, frame, dpr, 0.85);
    const workspace = await bounds(page.locator('.workspace'));
    const point = await aimIntoPreview(page, frame);
    const before = await camera(page);
    const host = await bounds(frame.locator('..'));
    const doc = frame.contentFrame().locator('html');
    const frameSize = await doc.evaluate(() => ({ w: innerWidth, h: innerHeight }));
    await doc.evaluate(el => window.addEventListener('wheel', event => {
      el.dataset.firstWheel = JSON.stringify({ x: event.clientX, y: event.clientY });
    }, { once: true, capture: true }));
    const expectedZoom = before.zoom * wheelTick120Factor;
    await page.keyboard.down('Control');
    try {
      await page.mouse.wheel(0, -100);
      await page.waitForFunction(expected => {
        const scene = document.querySelector('.canvas-space');
        return scene && Math.abs(new DOMMatrixReadOnly(getComputedStyle(scene).transform).a - expected) < 0.0001;
      }, before.zoom * wheelTick100Factor);
      const first = await camera(page);
      const local: { x: number; y: number } = JSON.parse(await doc.getAttribute('data-first-wheel') ?? '{}');
      expect([local.x, local.y].every(Number.isInteger)).toBe(true);
      const projected = { x: host.x + local.x * host.width / frameSize.w, y: host.y + local.y * host.height / frameSize.h };
      const error = Math.hypot(projected.x - point.x, projected.y - point.y);
      const measured = cursorDrift({ x: point.x - workspace.x, y: point.y - workspace.y }, before, first);
      const predicted = error * Math.abs(first.zoom / before.zoom - 1);
      expect(Math.abs(measured - predicted)).toBeLessThan(0.002);
      expect(error).toBeLessThan(Math.hypot(host.width / frameSize.w, host.height / frameSize.h));
      await info.attach('first-wheel', { body: JSON.stringify({ local, projected, point, error, measured, predicted }), contentType: 'application/json' });
      await page.mouse.wheel(0, 100);
      await page.waitForFunction(z => {
        const scene = document.querySelector('.canvas-space');
        return scene && Math.abs(new DOMMatrixReadOnly(getComputedStyle(scene).transform).a - z) < 0.0001;
      }, before.zoom);
      const reversed = await camera(page);
      expect(Math.hypot(reversed.x - before.x, reversed.y - before.y)).toBeLessThanOrEqual(0.02);
      await page.mouse.wheel(0, -120);
    } finally {
      await page.keyboard.up('Control');
    }
    await expect.poll(async () => (await camera(page)).zoom).toBeCloseTo(expectedZoom, 4);
    const samples = (await frame.contentFrame().locator('html').getAttribute('data-wheel-scales') ?? '')
      .split(',').filter(Boolean).map(Number);
    expect(samples).toHaveLength(3);
    for (const sample of samples) expect(sample).toBeCloseTo(0.85 * dpr, 4);
    const after = await camera(page);
    const x = point.x - workspace.x;
    const y = point.y - workspace.y;
    const drift = Math.hypot(
      (x - before.x) * after.zoom / before.zoom + after.x - x,
      (y - before.y) * after.zoom / before.zoom + after.y - y,
    );
    await info.attach('cursor-anchor', { body: JSON.stringify({ drift, samples }), contentType: 'application/json' });
    expect(drift).toBeLessThanOrEqual(1.5);

    const moved = { x: point.x + 64, y: point.y + 24 };
    await page.mouse.move(moved.x, moved.y);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -100);
    await page.keyboard.up('Control');
    await expect.poll(async () => (await camera(page)).zoom).toBeCloseTo(after.zoom * wheelTick100Factor, 4);
    const next = await camera(page);
    const movedX = moved.x - workspace.x, movedY = moved.y - workspace.y;
    expect(Math.hypot(next.x + (movedX - after.x) * next.zoom / after.zoom - movedX,
      next.y + (movedY - after.y) * next.zoom / after.zoom - movedY)).toBeLessThan(0.4);
  } finally {
    await browser.close();
  }
});

for (const [dpr, missed] of [[1.5, false], [2, false], [1.5, true]] as const) {
  test(`the editor handles ${missed ? 'missed release' : 'release'} outside a right-panned preview at DPR ${dpr}`, async ({ design }, info) => {
    const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-gpu', `--force-device-scale-factor=${dpr}`] });
    try {
      const page = await browser.newPage({ viewport, deviceScaleFactor: dpr });
      const frame = await openPreview(page, design);
      await settleZoom(page, frame, dpr, 0.85);
      const point = await aimIntoPreview(page, frame);
      const surface = page.locator('.workspace');
      const before = await camera(page);
      await page.mouse.down({ button: 'right' });
      await page.mouse.move(point.x + 36, point.y + 24, { steps: 6 });
      await expect(surface).toHaveClass(/\bdragging\b/);
      await expect.poll(async () => (await camera(page)).x - before.x).toBeCloseTo(36, 1);
      const lastHeld = await camera(page);
      expect(lastHeld.y - before.y).toBeCloseTo(24, 1);
      const observed = await page.evaluateHandle(() => {
        const events = { buttons: -1, released: false };
        window.addEventListener('pointermove', e => { if (e.isTrusted) events.buttons = e.buttons; }, true);
        window.addEventListener('mouseup', e => { if (e.isTrusted && e.button === 2) events.released = true; }, true);
        return events;
      });
      const end = { x: point.x - 605, y: point.y - (missed ? 243 : 323) };
      if (missed) {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...end, buttons: 0, button: 'none' });
      } else {
        await page.mouse.move(end.x, end.y);
        await page.mouse.up({ button: 'right' });
      }
      await expect(surface).not.toHaveClass(/\bdragging\b/);
      expect(await observed.jsonValue()).toEqual({ buttons: missed ? 0 : 2, released: !missed });
      const released = await camera(page);
      const delta = { x: released.x - before.x, y: released.y - before.y };
      await info.attach('host-pan-delta', { body: JSON.stringify(delta), contentType: 'application/json' });
      if (missed) expect(released).toEqual(lastHeld);
      expect(delta.x).toBeCloseTo(missed ? 36 : -605, 1);
      expect(delta.y).toBeCloseTo(missed ? 24 : -323, 1);
      await page.mouse.move(point.x, point.y);
      expect(await camera(page)).toEqual(released);
    } finally {
      await browser.close();
    }
  });
}

test('a fractional saved artboard origin lands on whole compositor pixels', async ({ design }, info) => {
  await design.stop();
  const path = join(design.projectRoot, 'canvases/landing/pages/main/artboards/desktop/artboard.json');
  const artboard = artboardSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  await writeFile(path, JSON.stringify({ ...artboard, position: { x: 0.013, y: 0.009 } }));
  await design.restart();
  const dpr = 1.25;
  const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-gpu', `--force-device-scale-factor=${dpr}`] });
  try {
    const page = await browser.newPage({ viewport, deviceScaleFactor: dpr });
    const frame = await openPreview(page, design);
    const readLayer = await observeArtboardLayer(page);
    for (const zoom of [0.85, 4]) {
      await settleZoom(page, frame, dpr, zoom);
      const rect = await bounds(frame);
      await expect.poll(() => {
        const layer = readLayer();
        return layer ? Math.hypot(layer.x - rect.x * dpr, layer.y - rect.y * dpr) : Infinity;
      }).toBeLessThanOrEqual(0.01);
      const layer = readLayer();
      if (!layer) throw new Error('Missing live iframe compositing transform');
      await info.attach(`compositor-${zoom}`, { body: JSON.stringify(layer), contentType: 'application/json' });
      expect(layer.scale).toBeCloseTo(1, 4);
      for (const origin of [layer.x, layer.y]) expect(Math.abs(origin - Math.round(origin))).toBeLessThanOrEqual(0.01);
    }
  } finally {
    await browser.close();
  }
});
