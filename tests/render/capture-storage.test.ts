import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createCapture } from '../../src/render/capture.js';
import { ReplayBrowser } from '../../src/render/replay.js';
import { ResourceStore } from '../../src/render/resources.js';
import { renderHarness } from './harness.js';

function latch() {
 let resolve = (): void => undefined;
 const promise = new Promise<void>(release => { resolve = release; });
 return { promise, resolve };
}

it('holds at most two PNGs across artboard and region captures until storage completes', async () => {
 const h = await renderHarness();
 const browser = new ReplayBrowser();
 const resources = new ResourceStore(path.join(h.dir, 'slow-resources'));
 const persist = resources.persist.bind(resources);
 const save = resources.saveCapture.bind(resources);
 const writing = latch();
 const saving = latch();
 let produced = 0, saved = 0, peak = 0;
 const storage = vi.spyOn(resources, 'persist').mockImplementation(async (...args) => {
  await writing.promise;
  return persist(...args);
 });
 const metadata = vi.spyOn(resources, 'saveCapture').mockImplementation(async capture => {
  await saving.promise;
  await save(capture);
  saved++;
 });
 const pagesByContext: Array<() => number> = [];
 const withReplay = browser.withReplay.bind(browser);
 const replay = vi.spyOn(browser, 'withReplay').mockImplementation((record, scale, use) =>
  withReplay(record, scale, current => {
   pagesByContext.push(() => current.context.pages().length);
   const screenshot = current.page.screenshot.bind(current.page);
   vi.spyOn(current.page, 'screenshot').mockImplementation(async options => {
    const bytes = await screenshot(options);
    peak = Math.max(peak, ++produced - saved);
    return bytes;
   });
   return use(current);
  }));
 try {
  const input = { workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop', viewport: { width: 240, height: 180 } };
  const record = await h.renderer.render(input);
  const capture = createCapture({ render: async () => record, getRender: async () => record, browser, resources });
  const jobs = Promise.allSettled(Array.from({ length: 8 }, (_, index) => index % 2
   ? capture.artboard(input)
   : capture.region({ workingCopyId: input.workingCopyId, renderId: record.renderId, rect: { x: 0, y: 0, width: 80, height: 50 } })));
  try {
   await expect.poll(() => storage.mock.calls.length, { timeout: 10_000 }).toBe(2);
   expect(replay).toHaveBeenCalledTimes(2);
   expect(pagesByContext.map(pages => pages())).toEqual([0, 0]);
   writing.resolve();
   await expect.poll(() => metadata.mock.calls.length, { timeout: 5000 }).toBe(2);
   expect(replay).toHaveBeenCalledTimes(2);
  } finally {
   writing.resolve();
   saving.resolve();
   expect((await jobs).map(result => result.status)).toEqual(Array(8).fill('fulfilled'));
  }
  expect(produced).toBe(8);
  expect(peak).toBe(2);
 } finally { await browser.close(); await h.close(); }
});
