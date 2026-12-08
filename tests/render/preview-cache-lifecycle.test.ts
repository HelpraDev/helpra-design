import { afterEach, expect, it, vi } from 'vitest';
import { PreviewCache } from '../../src/render/preview-cache.js';
import { previewCacheDefaults } from '../../src/render/preview-cache-config.js';
import type { sweepPreviewCache } from '../../src/render/preview-cache-sweep.js';
import { cacheId, deferred } from './preview-cache-fixture.js';

const sweep = vi.hoisted(() => vi.fn<typeof sweepPreviewCache>());
vi.mock('../../src/render/preview-cache-clock.js', () => ({
 preparePreviewClock: async () => ({ running: true, finish: async () => {} }),
}));
vi.mock('../../src/render/preview-cache-sweep.js', () => ({ sweepPreviewCache: sweep }));
const empty = { removed: 0, bytesFreed: 0, errors: 0 };

afterEach(() => {
 vi.useRealTimers();
 vi.restoreAllMocks();
 sweep.mockReset();
});

it('starts asynchronously, debounces build signals, coalesces a busy sweep and disposes unreferenced timers', async () => {
 vi.useFakeTimers();
 const blocked = deferred<typeof empty>();
 sweep.mockReturnValueOnce(blocked.promise).mockResolvedValue(empty);
 const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
 const timeout = vi.spyOn(globalThis, 'setTimeout');
 const interval = vi.spyOn(globalThis, 'setInterval');
 const cache = new PreviewCache({ stateDir: 'unused', isRegistered: () => true, evicted() {} },
  { ...previewCacheDefaults, intervalMs: 1000, buildDebounceMs: 100 });

 cache.start();
 cache.start();
 expect(sweep).not.toHaveBeenCalled();
 // The Node timer contract is unref() on both handles. Fake timers expose the same state.
 expect(timeout.mock.results[0]?.value.hasRef()).toBe(false);
 expect(interval.mock.results[0]?.value.hasRef()).toBe(false);
 await vi.advanceTimersByTimeAsync(0);
 expect(sweep).toHaveBeenCalledTimes(1);
 for (let index = 0; index < 20; index++) cache.built();
 await vi.advanceTimersByTimeAsync(2000);
 expect(sweep).toHaveBeenCalledTimes(1);
 blocked.resolve({ removed: 2, bytesFreed: 15, errors: 1 });
 await vi.advanceTimersByTimeAsync(99);
 expect(sweep).toHaveBeenCalledTimes(1);
 await vi.advanceTimersByTimeAsync(1);
 expect(sweep).toHaveBeenCalledTimes(2);
 for (let index = 0; index < 20; index++) cache.built();
 await vi.advanceTimersByTimeAsync(100);
 expect(sweep).toHaveBeenCalledTimes(3);
 await vi.advanceTimersByTimeAsync(900);
 expect(sweep).toHaveBeenCalledTimes(4);
 expect(log).toHaveBeenCalledExactlyOnceWith('Preview cache sweep: removed=2 bytesFreed=15 errors=1');

 cache.built();
 await cache.close();
 expect(vi.getTimerCount()).toBe(0);
 await vi.advanceTimersByTimeAsync(3000);
 expect(sweep).toHaveBeenCalledTimes(4);
});

it('protects multiple readers, in-flight builds and expiring pins and drains the active sweep on close', async () => {
 vi.useFakeTimers();
 const blocked = deferred<typeof empty>();
 sweep.mockReturnValue(blocked.promise);
 const cache = new PreviewCache({ stateDir: 'unused', isRegistered: () => true, evicted() {} }, { ...previewCacheDefaults, graceMs: 1, intervalMs: 600_000 });
 const id = cacheId(21);
 const releaseA = cache.hold(id), releaseB = cache.hold(id);
 const pin = cacheId(22);
 cache.pinFor(pin, 50);
 cache.start();
 await vi.advanceTimersByTimeAsync(0);
 const ports = sweep.mock.calls[0]?.[0];
 if (!ports) throw new Error('Missing sweep');
 expect(cache.hold('../outside')).toBeUndefined();
 expect(ports.protected(pin, 1)).toBe(true);
 expect(ports.protected(id, 1)).toBe(true);
 expect(ports.beginEviction(id)).toBeUndefined();
 releaseA?.();
 expect(ports.protected(id, 1)).toBe(true);
 releaseB?.();
 const finishRemoval = ports.beginEviction(id);
 expect(finishRemoval).toBeTypeOf('function');
 expect(cache.hold(id)).toBeUndefined();
 finishRemoval?.();
 await vi.advanceTimersByTimeAsync(120_001);
 expect(ports.protected(pin, 1)).toBe(false);
 expect(ports.protected(id, 1)).toBe(false);

 let closed = false;
 const closing = cache.close().then(() => { closed = true; });
 expect(ports.signal.aborted).toBe(true);
 await vi.advanceTimersByTimeAsync(0);
 expect(closed).toBe(false);
 blocked.resolve(empty);
 await closing;
 expect(vi.getTimerCount()).toBe(0);
});

it('schedules a periodic sweep ahead of longer build debounce and allows display leases to expire', async () => {
 vi.useFakeTimers();
 sweep.mockResolvedValue(empty);
 const cache = new PreviewCache({ stateDir: 'unused', isRegistered: () => true, evicted() {} },
  { ...previewCacheDefaults, intervalMs: 1000, buildDebounceMs: 3000, graceMs: 1 });
 const id = cacheId(31);
 cache.start();
 await vi.advanceTimersByTimeAsync(1);
 cache.built();
 await cache.displayLease(id, 'first-frame', true, 'viewer', 'session');
 await cache.displayLease(id, 'second-frame', true, 'viewer', 'session');
 await cache.displayLease(id, 'first-frame', false, 'viewer', 'session');
 await vi.advanceTimersByTimeAsync(1000);
 expect(sweep).toHaveBeenCalledTimes(2);
 expect(sweep.mock.calls[1]?.[0].protected(id, 1)).toBe(true);
 await vi.advanceTimersByTimeAsync(120_000);
 expect(sweep.mock.lastCall?.[0].protected(id, 1)).toBe(false);
 await cache.close();
});
