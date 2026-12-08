import { expect, it, vi } from 'vitest';
import { ReplayBrowser } from '../../src/render/replay.js';
import { renderHarness } from './harness.js';

it('bounds replay contexts, rejects excess queued requests and releases slots after each capture', async () => {
 const h = await renderHarness();
 const browser = new ReplayBrowser();
 let release = (): void => undefined;
 const hold = new Promise<void>(resolve => { release = resolve; });
 let active = 0;
 let peak = 0;
 try {
  const record = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop' });
  const inspect = () => browser.withReplay(record, 1, async ({ page }) => {
   active++;
   peak = Math.max(active, peak);
   try {
    await hold;
    return page.locator('[data-design-id="hero-primary-control"]').count();
   } finally { active--; }
  });
  const accepted = Promise.all(Array.from({ length: 10 }, inspect));
  // Keep early failures observable while the accepted replays are held.
  void accepted.catch(() => undefined);
  try {
   await expect(inspect()).rejects.toMatchObject({ code: 'resource_limit' });
   await expect.poll(() => active, { timeout: 10_000 }).toBe(2);
  } finally {
   release();
   await expect(accepted).resolves.toEqual(Array(10).fill(1));
  }
  expect(peak).toBe(2);
  expect(active).toBe(0);
 } finally { await browser.close(); await h.close(); }
});

it('closes two stalled replay contexts at the deadline and admits a healthy request', async () => {
 const h = await renderHarness();
 const browser = new ReplayBrowser();
 try {
  const record = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop' });
  const opened: Array<() => number> = [];
  const stalled = Array.from({ length: 2 }, () => browser.withReplay(record, 1, async ({ context, page }) => {
   opened.push(() => context.pages().length);
   return page.evaluate(() => new Promise<never>(() => undefined));
  }));
  const outcomes = Promise.allSettled(stalled);
  await expect.poll(() => opened.length, { timeout: 10_000 }).toBe(2);
  const healthy = browser.withReplay(record, 1, replay => replay.page.locator('[data-design-id="hero-primary-control"]').count());

  await expect(outcomes).resolves.toEqual(Array(2).fill({
   status: 'rejected', reason: expect.objectContaining({ code: 'capture_unavailable', message: 'Chromium replay deadline exceeded' }),
  }));
  expect(opened.map(pages => pages())).toEqual([0, 0]);
  await expect(healthy).resolves.toBe(1);
 } finally { await browser.close(); await h.close(); }
});

it('drains the renderer with one shutdown cutoff for stalled and queued inspections', async () => {
 const h = await renderHarness();
 const inspectPage = vi.spyOn(ReplayBrowser.prototype, 'inspectPage').mockImplementation(async (_, { page }) =>
  page.evaluate(() => new Promise<never>(() => undefined)));
 try {
  const record = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop' });
  const inspect = (y: number) => h.renderer.inspectDom({ renderId: record.renderId, scroll: { x: 0, y } });
  const outcomes = Promise.allSettled(Array.from({ length: 4 }, (_, index) => inspect(index)));
  await expect.poll(() => inspectPage.mock.calls.length, { timeout: 10_000 }).toBe(2);

  const closing = h.renderer.close();
  await expect(inspect(5)).rejects.toMatchObject({ code: 'service_unavailable' });
  const settled = await outcomes;
  expect(settled.every(result => result.status === 'rejected')).toBe(true);
  expect(settled).toContainEqual({
   status: 'rejected', reason: expect.objectContaining({ code: 'service_unavailable', message: 'Renderer is closed' }),
  });
  await closing;
 } finally { inspectPage.mockRestore(); await h.close(); }
}, 25_000);
