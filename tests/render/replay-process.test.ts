import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { launchReplayChromium, type ReplayChromium } from '../../src/render/replay-chromium.js';
import { ReplayBrowser } from '../../src/render/replay.js';
import { renderHarness } from './harness.js';

function holdProcessExit({ server }: ReplayChromium) {
 let release = (): void => undefined;
 const held = new Promise<void>(resolve => { release = resolve; });
 const kill = server.kill.bind(server);
 const forceKill = vi.spyOn(server, 'kill').mockImplementation(async () => {
  await held;
  await kill();
 });
 return { release, forceKill };
}

it('awaits Chromium process exit when graceful shutdown reports success without stopping it', async () => {
 const h = await renderHarness();
 const managed = await launchReplayChromium();
 const child = managed.server.process();
 const gracefulClose = vi.spyOn(managed.server, 'close').mockImplementation(() => managed.browser.close());
 const forceKill = vi.spyOn(managed.server, 'kill');
 const browser = new ReplayBrowser(undefined, async () => managed);
 try {
  const record = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop' });
  await browser.inspect(record);
  expect(child.exitCode).toBeNull();
  expect(child.signalCode).toBeNull();

  await browser.close();

  expect(gracefulClose).toHaveBeenCalledTimes(1);
  expect(forceKill).toHaveBeenCalledTimes(1);
  expect(child.signalCode ?? child.exitCode).not.toBeNull();
 } finally {
  await managed.server.kill();
  await browser.close();
  await h.close();
 }
});

it('waits for stalled Chromium to exit before concurrent replays launch its replacement', async () => {
 const h = await renderHarness();
 const managed = await launchReplayChromium();
 const child = managed.server.process();
 const stalledClose = () => new Promise<void>(() => undefined);
 const closeContext = vi.fn(stalledClose);
 const gracefulClose = vi.spyOn(managed.server, 'close').mockImplementation(stalledClose);
 const { release, forceKill } = holdProcessExit(managed);
 const order: string[] = [];
 child.once('exit', () => order.push('old process exited'));
 const launch = vi.fn(async () => {
  order.push('replacement launch started');
  return launchReplayChromium();
 }).mockResolvedValueOnce(managed);
 const browser = new ReplayBrowser(undefined, launch);
 try {
  const record = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop' });
  const replay = browser.withReplay(record, 1, async ({ context, page }) => {
   vi.spyOn(context, 'close').mockImplementation(closeContext);
   await page.evaluate(() => new Promise<never>(() => undefined));
  });
  await expect(replay).rejects.toMatchObject({
   code: 'capture_unavailable', message: 'Chromium replay deadline exceeded',
  });
  expect(closeContext).toHaveBeenCalledTimes(1);
  const replacements = Promise.allSettled([browser.inspect(record), browser.inspect(record)]);
  await expect.poll(() => forceKill.mock.calls.length, { timeout: 4000 }).toBe(1);
  expect(child.signalCode ?? child.exitCode).toBeNull();
  expect(launch).toHaveBeenCalledTimes(1);
  release();

  expect((await replacements).map(result => result.status)).toEqual(['fulfilled', 'fulfilled']);
  expect(launch).toHaveBeenCalledTimes(2);
  expect(order).toEqual(['old process exited', 'replacement launch started']);
  await browser.close();

  expect(gracefulClose).toHaveBeenCalledTimes(1);
  expect(child.signalCode ?? child.exitCode).not.toBeNull();
 } finally {
  release();
  await managed.server.kill();
  await browser.close();
  await h.close();
 }
});

it('keeps the shared replacement launch when an earlier waiter reaches its deadline', async () => {
 const h = await renderHarness();
 const managed = await launchReplayChromium();
 const child = managed.server.process();
 vi.spyOn(managed.server, 'close').mockResolvedValue(undefined);
 const { release, forceKill } = holdProcessExit(managed);
 const launch = vi.fn(() => launchReplayChromium()).mockResolvedValueOnce(managed);
 const browser = new ReplayBrowser(undefined, launch);
 try {
  const record = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop' });
  await browser.inspect(record);
  await managed.browser.close();
  await expect.poll(() => forceKill.mock.calls.length, { timeout: 4000 }).toBe(1);

  const early = Promise.allSettled([browser.inspect(record)]);
  await delay(10_000);
  const later = Promise.allSettled([browser.inspect(record)]);
  await expect(early).resolves.toEqual([{
   status: 'rejected',
   reason: expect.objectContaining({ code: 'capture_unavailable', message: 'Chromium replay deadline exceeded' }),
  }]);
  expect(launch).toHaveBeenCalledTimes(1);
  expect(child.exitCode ?? child.signalCode).toBeNull();
  release();

  await expect(later).resolves.toEqual([{
   status: 'fulfilled', value: expect.objectContaining({ renderId: record.renderId }),
  }]);
  expect(launch).toHaveBeenCalledTimes(2);
  expect(child.exitCode ?? child.signalCode).not.toBeNull();
 } finally {
  release();
  await managed.server.kill();
  await browser.close();
  await h.close();
 }
});

it('cancels the shared replacement launch on shutdown while the old process is still exiting', async () => {
 const h = await renderHarness();
 const managed = await launchReplayChromium();
 vi.spyOn(managed.server, 'close').mockResolvedValue(undefined);
 const { release, forceKill } = holdProcessExit(managed);
 const launch = vi.fn(() => launchReplayChromium()).mockResolvedValueOnce(managed);
 const browser = new ReplayBrowser(undefined, launch);
 try {
  const record = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: 'artboard-landing-desktop' });
  await browser.inspect(record);
  await managed.browser.close();
  await expect.poll(() => forceKill.mock.calls.length, { timeout: 4000 }).toBe(1);

  const waiting = Promise.allSettled([browser.inspect(record), browser.inspect(record)]);
  const closing = browser.close();
  await expect(waiting).resolves.toEqual(Array(2).fill({
   status: 'rejected', reason: expect.objectContaining({ code: 'service_unavailable', message: 'Renderer is closed' }),
  }));
  release();
  await closing;
  expect(launch).toHaveBeenCalledTimes(1);
 } finally {
  release();
  await managed.server.kill();
  await browser.close();
  await h.close();
 }
});
