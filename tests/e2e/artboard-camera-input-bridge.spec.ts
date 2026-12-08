import type { Page } from '@playwright/test';
import { aimIntoPreview, bounds, camera, cursorDrift, openPreview } from './artboard-camera-fixture.js';
import { expect, test } from './fixture.js';

function holdPreviewWheels(page: Page, type: 'wheel' | 'zoom-wheel' = 'wheel') {
  return page.evaluateHandle(type => {
    const events: MessageEvent[] = [];
    function hold(event: MessageEvent) {
      if (event.data?.type === type) { event.stopImmediatePropagation(); events.push(event); }
    }
    window.addEventListener('message', hold, true);
    function deliver(e: MessageEvent, point?: { clientX: number; clientY: number }) {
      const data = point ? { ...e.data, payload: { ...e.data.payload, ...point } } : e.data;
      window.dispatchEvent(new MessageEvent('message', { data, source: e.source, origin: e.origin }));
    }
    return { events, deliver, release: () => window.removeEventListener('message', hold, true) };
  }, type);
}

function useLegacyWheel(page: Page, legacy: 'wheel' | 'zoom-wheel', trackedMobile = false) {
  return page.addInitScript(({ type, trackedMobile }) => {
    if (window !== top) {
      if (trackedMobile) return;
      window.addEventListener('message', e => {
        if (e.data?.type === 'enable-wheel-tracking') e.stopImmediatePropagation();
      }, true);
      return;
    }
    if (type === 'wheel' && !trackedMobile) return;
    window.addEventListener('message', e => {
      if (e.data?.type !== 'wheel') return;
      if (trackedMobile) {
        // Keep mobile's negotiated SDK intact and replay the desktop source in its legacy format.
        const desktop = document.querySelector<HTMLIFrameElement>('[data-artboard-id="artboard-landing-desktop"] [data-preview-layer="current"] iframe');
        if (e.source !== desktop?.contentWindow || e.data.payload.occurredAt === undefined) return;
      }
      e.stopImmediatePropagation();
      const { clientX, clientY, screenX, screenY, deltaY, deltaMode, deltaX, ctrlKey, metaKey } = e.data.payload;
      const position = { clientX, clientY, screenX, screenY, deltaY, deltaMode };
      const payload = type === 'wheel' ? { ...position, deltaX, ctrlKey, metaKey } : position;
      window.dispatchEvent(new MessageEvent('message', { source: e.source, origin: e.origin, data: { ...e.data, type, payload } }));
    }, true);
  }, { type: legacy, trackedMobile });
}

test('two trusted preview wheel positions without a pointermove use their own anchors', async ({ page, design }) => {
  const frame = await openPreview(page, design);
  const html = frame.contentFrame().locator('html');
  const area = await bounds(page.locator('.workspace'));
  const start = await aimIntoPreview(page, frame);
  const next = { x: start.x + 160, y: start.y + 30 };
  const samples = await html.evaluateHandle(() => {
    let moves = 0;
    const wheels: { trusted: boolean; moves: number }[] = [];
    window.addEventListener('pointermove', () => moves++, true);
    window.addEventListener('wheel', e => wheels.push({ trusted: e.isTrusted, moves }), true);
    return wheels;
  });
  const cdp = await page.context().newCDPSession(page);
  async function wheel(point: typeof start) {
    const before = await camera(page);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', modifiers: 2, deltaX: 0, deltaY: -100, ...point });
    await page.waitForFunction(z => new DOMMatrixReadOnly(document.querySelector<HTMLElement>('.canvas-space')?.style.transform).a > z, before.zoom);
    return before;
  }
  await wheel(start);
  const before = await wheel(next);
  expect(await samples.jsonValue()).toEqual([{ trusted: true, moves: 0 }, { trusted: true, moves: 0 }]);
  expect(cursorDrift({ x: next.x - area.x, y: next.y - area.y }, before, await camera(page))).toBeLessThan(0.2);
});

test('a stationary tracked wheel can transiently carry the host viewport coordinates', async ({ page, design }) => {
  const frame = await openPreview(page, design);
  const html = frame.contentFrame().locator('html');
  const area = await bounds(page.locator('.workspace'));
  const host = await bounds(frame.locator('..'));
  const size = await html.evaluate(() => ({ w: innerWidth, h: innerHeight }));
  const first = { x: 440, y: 300 };
  const cursor = { x: host.x + first.x * host.width / size.w, y: host.y + first.y * host.height / size.h };
  const before = await camera(page);
  for (const local of [first, cursor, first]) {
    const previous = await camera(page);
    await html.dispatchEvent('wheel', {
      ctrlKey: true, deltaY: -100, clientX: local.x, clientY: local.y, screenX: 609, screenY: 433,
    });
    await page.waitForFunction(z => new DOMMatrixReadOnly(document.querySelector<HTMLElement>('.canvas-space')?.style.transform).a > z, previous.zoom);
    expect(cursorDrift({ x: cursor.x - area.x, y: cursor.y - area.y }, before, await camera(page))).toBeLessThan(0.02);
  }
  // The same numbers are also a valid iframe-local point after a physical move.
  const moved = await bounds(frame.locator('..'));
  const next = { x: moved.x - area.x + cursor.x * moved.width / size.w, y: moved.y - area.y + cursor.y * moved.height / size.h };
  const previous = await camera(page);
  await html.dispatchEvent('wheel', { ctrlKey: true, deltaY: -100, clientX: cursor.x, clientY: cursor.y, screenX: 769, screenY: 463 });
  await page.waitForFunction(z => new DOMMatrixReadOnly(document.querySelector<HTMLElement>('.canvas-space')?.style.transform).a > z, previous.zoom);
  expect(cursorDrift(next, previous, await camera(page))).toBeLessThan(0.02);
});

async function moveOnHost(page: Page) {
  const received = page.evaluate(() => new Promise<{ x: number; y: number }>(resolve => {
    window.addEventListener('pointermove', e => {
      if (e.isTrusted) resolve({ x: e.screenX - e.clientX, y: e.screenY - e.clientY });
    }, { capture: true, once: true });
  }));
  await page.mouse.move(12, 140);
  return received;
}

for (const legacy of ['wheel', 'zoom-wheel'] as const) {
  for (const confirmAfterPan of [false, true]) {
    test(`a delayed legacy ${legacy} uses its physical screen anchor ${confirmAfterPan ? 'after a host pointermove confirms the pan' : 'without a pan'}`, async ({ page, design }, info) => {
      await useLegacyWheel(page, legacy);
      const frame = await openPreview(page, design);
      await page.clock.install();
      await page.clock.pauseAt(Date.now() + 1000);
      const html = frame.contentFrame().locator('html');
      let screenOffset;
      if (confirmAfterPan) {
        const before = await camera(page);
        await page.locator('.workspace').dispatchEvent('wheel', { deltaX: -120 });
        expect((await camera(page)).x - before.x).toBeCloseTo(120, 3);
        screenOffset = await moveOnHost(page);
      }
      const host = await bounds(frame.locator('..'));
      const size = await html.evaluate(() => ({ w: innerWidth, h: innerHeight }));
      const workspace = await bounds(page.locator('.workspace'));
      const point = { x: host.x - workspace.x + 440 * host.width / size.w, y: host.y - workspace.y + 300 * host.height / size.h };
      const screenX = screenOffset ? point.x + workspace.x + screenOffset.x : 609;
      const screenY = screenOffset ? point.y + workspace.y + screenOffset.y : 433;
      const start = await camera(page);
      for (const clientX of [440, 460]) {
        const before = await camera(page);
        await html.dispatchEvent('wheel', { ctrlKey: true, deltaY: -100, clientX, clientY: 300, screenX, screenY });
        await expect.poll(async () => (await camera(page)).zoom).toBeGreaterThan(before.zoom);
      }
      const drift = cursorDrift(point, start, await camera(page));
      await info.attach('legacy-drift', { body: String(drift), contentType: 'text/plain' });
      expect(drift).toBeLessThan(0.02);
    });
  }
}

for (const legacy of ['wheel', 'zoom-wheel'] as const) {
  for (const next of [0, 350, 'host move', 'mobile wheel'] as const) {
    test(`a legacy ${legacy} delivered after a host pan and ${typeof next === 'number' ? next + ' ms' : next} leaves the next wheel at its own position`, async ({ page, design }, info) => {
      await useLegacyWheel(page, legacy, next === 'mobile wheel');
      const frame = await openPreview(page, design);
      const html = frame.contentFrame().locator('html');
      const surface = page.locator('.workspace');
      const workspace = await bounds(surface);
      const host = await bounds(frame.locator('..'));
      const size = await html.evaluate(() => ({ w: innerWidth, h: innerHeight }));
      const point = { x: host.x + 200 * host.width / size.w, y: host.y + 200 * host.height / size.h };
      if (next === 0) {
        await page.clock.install();
        await page.clock.pauseAt(Date.now() + 1000);
      }
      const queue = await holdPreviewWheels(page, legacy);
      if (next === 'host move') {
        await page.mouse.move(point.x, point.y);
        await page.keyboard.down('Control');
        await page.mouse.wheel(0, -100);
        await page.keyboard.up('Control');
      } else await html.dispatchEvent('wheel', {
        ctrlKey: true, deltaY: -100, clientX: 200, clientY: 200, screenX: 360, screenY: 334,
      });
      await expect.poll(() => queue.evaluate(q => q.events.length)).toBe(1);
      await queue.evaluate(q => q.release());
      const initial = await camera(page);
      await surface.dispatchEvent('wheel', { deltaX: -120 });
      const panned = await camera(page);
      expect(panned.x - initial.x).toBeCloseTo(120, 3);
      if (next === 350) await page.waitForTimeout(next);
      if (next === 'host move') {
        await moveOnHost(page);
        await page.mouse.move(point.x, point.y);
      }
      if (next === 'mobile wheel') {
        const observed = await page.evaluateHandle(() => {
          const samples = { pointers: 0, channel: '' };
          for (const type of ['pointermove', 'pointerdown', 'pointerup']) {
            window.addEventListener(type, e => { if (e.isTrusted) samples.pointers++; }, true);
          }
          window.addEventListener('message', e => {
            if (e.data?.type === 'wheel' && typeof e.data.payload.occurredAt === 'number') samples.channel = e.data.channelId;
          }, true);
          return samples;
        });
        const mobile = page.locator('[data-artboard-id="artboard-landing-mobile"] [data-preview-layer="current"] iframe');
        await mobile.contentFrame().locator('html').dispatchEvent('wheel', { ctrlKey: true, deltaY: -1, clientX: 100, clientY: 120 });
        await expect.poll(async () => (await camera(page)).zoom).toBeGreaterThan(panned.zoom);
        const { channel, pointers } = await observed.jsonValue();
        expect(pointers).toBe(0);
        expect(channel).toBeTruthy();
        expect(channel).not.toBe(await queue.evaluate(q => q.events[0]?.data.channelId));
      }
      const preDelivery = await camera(page);
      await queue.evaluate(q => {
        const [packet] = q.events;
        if (!packet || 'occurredAt' in packet.data.payload || 'pointerSequence' in packet.data.payload) throw new Error('Expected a legacy wheel');
        q.deliver(packet);
      });
      const before = await camera(page);
      expect(before.zoom).toBeGreaterThan(preDelivery.zoom);
      const moved = await bounds(frame.locator('..'));
      // Replay the bridge coordinates directly: constructing another WheelEvent truncates fractions in Chromium.
      await queue.evaluate((q, local) => q.deliver(q.events[0]!, local), {
        clientX: (point.x - moved.x) * size.w / moved.width, clientY: (point.y - moved.y) * size.h / moved.height,
      });
      await expect.poll(async () => (await camera(page)).zoom).toBeGreaterThan(before.zoom);
      const drift = cursorDrift({ x: point.x - workspace.x, y: point.y - workspace.y }, before, await camera(page));
      await info.attach('legacy-drift', { body: String(drift), contentType: 'text/plain' });
      expect(drift).toBeLessThanOrEqual(0.002);
    });
  }
}

test.describe('legacy anchor calibration at DPR 1.25', () => {
  test.use({ deviceScaleFactor: 1.25 });
  for (const legacy of ['wheel', 'zoom-wheel'] as const) {
    test(`a trusted ${legacy} validates a stationary series after a pan`, async ({ page, design }, info) => {
      await useLegacyWheel(page, legacy);
      const frame = await openPreview(page, design);
      const surface = page.locator('.workspace');
      const initial = await camera(page);
      await surface.dispatchEvent('wheel', { deltaX: -120 });
      const start = await camera(page);
      expect(start.x - initial.x).toBeCloseTo(120, 3);
      expect(await page.evaluate(() => devicePixelRatio)).toBe(1.25);
      const offset = await moveOnHost(page);
      const point = await aimIntoPreview(page, frame);
      const area = await bounds(surface);
      const host = await bounds(frame.locator('..'));
      const html = frame.contentFrame().locator('html');
      const size = await html.evaluate(() => ({ w: innerWidth, h: innerHeight }));
      const trusted = await html.evaluateHandle(() => {
        const events: boolean[] = [];
        window.addEventListener('wheel', e => events.push(e.isTrusted), true);
        return events;
      });
      const queue = await holdPreviewWheels(page, legacy);
      await page.keyboard.down('Control');
      await page.mouse.wheel(0, -100);
      await page.keyboard.up('Control');
      await expect.poll(() => queue.evaluate(q => q.events.length)).toBe(1);
      expect(await trusted.jsonValue()).toEqual([true]);
      const first = await queue.evaluate(q => {
        const [packet] = q.events;
        if (!packet) throw new Error('Missing legacy wheel');
        q.release();
        q.deliver(packet);
        return packet.data.payload as { clientX: number; clientY: number; screenX: number; screenY: number };
      });
      const middle = await camera(page);
      expect(middle.zoom).toBeGreaterThan(start.zoom);
      const projected = { x: host.x + first.clientX * host.width / size.w, y: host.y + first.clientY * host.height / size.h };
      const error = Math.hypot(projected.x - (first.screenX - offset.x), projected.y - (first.screenY - offset.y));
      await info.attach('calibration', { body: JSON.stringify({ error, point, first, offset, projected }), contentType: 'application/json' });
      expect(error).toBeLessThan(4);
      // The next tick carries an old iframe-local X, but the same physical screen coordinates.
      await queue.evaluate((q, local) => q.deliver(q.events[0]!, local), { clientX: first.clientX + 20, clientY: first.clientY });
      const end = await camera(page);
      expect(end.zoom).toBeGreaterThan(middle.zoom);
      const drift = cursorDrift({ x: projected.x - area.x, y: projected.y - area.y }, start, end);
      await info.attach('legacy-drift', { body: String(drift), contentType: 'text/plain' });
      expect(drift).toBeLessThan(0.02);
    });
  }
});

for (const timing of ['stale', 'fresh'] as const) {
  test(`a ${timing} preview wheel during a camera flight ${timing === 'stale' ? 'preserves' : 'cancels'} the flight`, async ({ page, design }, info) => {
    const frame = await openPreview(page, design);
    const surface = page.locator('.workspace');
    const mobile = page.locator('article[data-artboard-id="artboard-landing-mobile"]');
    await page.locator('.canvas-breadcrumb-trigger').click();
    const panel = page.getByTestId('canvas-nav-panel');
    const target = panel.getByRole('button', { name: 'landing mobile', exact: true });
    await expect(target).toBeVisible();
    await page.clock.install();
    await page.clock.pauseAt(Date.now() + 1000);
    const queue = await holdPreviewWheels(page);
    async function sampleWheel() {
      await frame.contentFrame().locator('html').evaluate(el => {
        const e = new WheelEvent('wheel', { ctrlKey: true, deltaY: -100, clientX: 440, clientY: 300, bubbles: true, cancelable: true });
        // Chromium's Event.timeStamp otherwise uses real time while the flight uses the test clock.
        Object.defineProperty(e, 'timeStamp', { value: performance.now() });
        el.dispatchEvent(e);
      });
      await expect.poll(() => queue.evaluate(q => q.events.length)).toBe(1);
    }
    if (timing === 'stale') await sampleWheel();
    await page.clock.runFor(16);
    await surface.dispatchEvent('wheel', { deltaX: -120 });
    const before = await camera(page);
    await target.evaluate(button => { if (button instanceof HTMLButtonElement) button.click(); });
    await expect(mobile).toHaveClass(/\bactive\b/);
    await page.clock.runFor(48);
    const midFlight = await camera(page);
    expect(Math.abs(midFlight.x - before.x)).toBeGreaterThan(10);
    if (timing === 'fresh') await sampleWheel();
    await queue.evaluate(q => {
      q.release();
      const [packet] = q.events;
      if (!packet || typeof packet.data.payload.occurredAt !== 'number') throw new Error('Expected a tracked wheel');
      q.deliver(packet);
    });
    const delivered = await camera(page);
    await page.clock.runFor(420);
    const final = await camera(page);
    if (timing === 'fresh') {
      expect(delivered.zoom).toBeGreaterThan(midFlight.zoom);
      expect(final).toEqual(delivered);
    } else {
      expect(delivered).toEqual(midFlight);
      const board = await bounds(mobile), nav = await bounds(panel), workspace = await bounds(surface);
      const center = (nav.x + nav.width + 12 + workspace.x + workspace.width - 40) / 2;
      const error = Math.abs(board.x + board.width / 2 - center);
      await info.attach('flight-target-error', { body: String(error), contentType: 'text/plain' });
      expect(error).toBeLessThan(8);
    }
  });
}

test('queued preview wheels from different input bursts use fresh geometry even if delivered together', async ({ page, design }) => {
  const frame = await openPreview(page, design);
  const html = frame.contentFrame().locator('html');
  const size = await html.evaluate(() => ({ w: innerWidth, h: innerHeight }));
  const queue = await holdPreviewWheels(page);
  const wheel = (clientX: number) => html.dispatchEvent('wheel', { ctrlKey: true, deltaY: -100, clientX, clientY: 300, screenX: 609, screenY: 433 });
  await wheel(440);
  await expect.poll(() => queue.evaluate(q => q.events.length)).toBe(1);
  await page.waitForTimeout(408);
  // One local pixel stays within Chromium's normal rounding tolerance for a stationary wheel.
  await wheel(441);
  await expect.poll(() => queue.evaluate(q => q.events.length)).toBe(2);
  const result = await queue.evaluate((q, size) => {
    const surface = document.querySelector<HTMLElement>('.workspace');
    const scene = surface?.querySelector<HTMLElement>('.canvas-space');
    const host = surface?.querySelector('[data-artboard-id="artboard-landing-desktop"] [data-preview-layer="current"] iframe')?.parentElement;
    if (!surface || !scene || !host) throw new Error('Missing preview geometry');
    const snapshot = () => {
      const m = new DOMMatrixReadOnly(scene.style.transform);
      return { x: m.e, y: m.f, zoom: m.a };
    };
    q.release();
    const [first, second] = q.events;
    if (!first || !second) throw new Error('Expected two queued preview wheels');
    const initial = snapshot();
    q.deliver(first);
    const before = snapshot();
    const r = host.getBoundingClientRect(), area = surface.getBoundingClientRect();
    const p = second.data.payload;
    const point = { x: r.x - area.x + p.clientX * r.width / size.w, y: r.y - area.y + p.clientY * r.height / size.h };
    q.deliver(second);
    return { initial, before, after: snapshot(), point, sampleGap: p.occurredAt - first.data.payload.occurredAt };
  }, size);
  expect(result.sampleGap).toBeGreaterThan(280);
  expect(result.before.zoom).toBeGreaterThan(result.initial.zoom);
  expect(result.after.zoom).toBeGreaterThan(result.before.zoom);
  expect(cursorDrift(result.point, result.before, result.after)).toBeLessThan(0.02);
});

for (const ending of ['pointerup', 'pointercancel'] as const) {
  test(`preview ${ending} flushes the final camera before immediate paste`, async ({ page, design }) => {
    const frame = await openPreview(page, design);
    const surface = page.locator('.workspace');
    await surface.focus();
    await page.keyboard.press('Control+c');
    const start = await aimIntoPreview(page, frame);
    const before = await camera(page);
    const area = await bounds(surface);
    const html = frame.contentFrame().locator('html');
    const size = await html.evaluate(() => ({ w: innerWidth, h: innerHeight }));
    const phases = await page.evaluateHandle(() => {
      const observed: string[] = [];
      window.addEventListener('message', e => { if (e.data?.type === 'pan') observed.push(e.data.payload.phase); }, true);
      window.addEventListener('pointerup', () => observed.push('host-up'), true);
      return observed;
    });
    const press = await html.evaluateHandle(() => {
      const press = { id: 0, x: 0, y: 0 };
      window.addEventListener('pointerdown', e => Object.assign(press, { id: e.pointerId, x: e.screenX, y: e.screenY }), { once: true, capture: true });
      return press;
    });
    await page.mouse.down({ button: 'right' });
    await page.mouse.move(start.x + 18, start.y + 12);
    await expect(surface).toHaveClass(/\bdragging\b/);
    // Keep the real button pressed at OS level so only the preview bridge can end this gesture.
    await press.evaluate((p, ending) => {
      const dispatch = (type: string, x: number, y: number, buttons: number) => document.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerId: p.id, button: 2, buttons, screenX: x, screenY: y,
      }));
      dispatch('pointermove', p.x + 30, p.y + 20, 2);
      dispatch(ending, ending === 'pointerup' ? p.x + 45 : 0, ending === 'pointerup' ? p.y + 33 : 0, 0);
    }, ending);
    await expect(surface).not.toHaveClass(/\bdragging\b/);
    const events = await phases.jsonValue();
    expect(events).not.toContain('host-up');
    expect(events.at(-1)).toBe(ending === 'pointerup' ? 'end' : 'cancel');
    const delta = ending === 'pointerup' ? { x: 45, y: 33 } : { x: 30, y: 20 };
    const after = await camera(page);
    expect(after).toEqual({ ...before, x: before.x + delta.x, y: before.y + delta.y });
    await surface.focus();
    const request = page.waitForRequest('**/api/operations/design_duplicate_artboard');
    await page.keyboard.press('Control+v');
    expect((await request).postDataJSON().placement).toMatchObject({
      x: Math.round((start.x + delta.x - area.x - after.x) / after.zoom - size.w / 2),
      y: Math.round((start.y + delta.y - area.y - after.y) / after.zoom - size.h / 2),
    });
    await page.mouse.up({ button: 'right' });
  });
}
