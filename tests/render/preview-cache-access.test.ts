import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { PreviewCacheAccess } from '../../src/render/preview-cache-access.js';
import { sweepPreviewCache } from '../../src/render/preview-cache-sweep.js';
import { previewCacheDefaults } from '../../src/render/preview-cache-config.js';
import { cacheBuild, old } from './preview-cache-fixture.js';

const clockFailure = vi.hoisted(() => vi.fn<() => boolean>());
const touchFailure = vi.hoisted(() => vi.fn<() => boolean>());
vi.mock('node:fs/promises', async importOriginal => {
 const fs = await importOriginal<typeof import('node:fs/promises')>();
 return { ...fs, async writeFile(...args: Parameters<typeof fs.writeFile>) {
  if (String(args[0]).includes('.preview-clock.json.') && clockFailure()) throw Object.assign(new Error('read only'), { code: 'EROFS' });
  return fs.writeFile(...args);
 }, async lutimes(...args: Parameters<typeof fs.lutimes>) {
  if (touchFailure()) throw Object.assign(new Error('write denied'), { code: 'EPERM' });
  return fs.lutimes(...args);
 } };
});

afterEach(() => vi.useRealTimers());

it('uses the full A-B-A access order to evict B after grace', async () => {
 const state = await mkdtemp(path.join(tmpdir(), 'preview-cache-recency-'));
 try {
  const first = await cacheBuild(state, 1), second = await cacheBuild(state, 2);
  vi.useFakeTimers({ toFake: ['Date', 'performance'] });
  const access = new PreviewCacheAccess(state);
  await access.use(first.id);
  vi.advanceTimersByTime(1000);
  await access.use(second.id);
  vi.advanceTimersByTime(1000);
  await access.use(first.id);
  vi.advanceTimersByTime(10 * 60_000);
  const evicted: string[] = [];
  await sweepPreviewCache({
   stateDir: state, config: { ...previewCacheDefaults, graceMs: 1000, keepRecent: 1 },
   signal: new AbortController().signal, isRegistered: () => false, current: async () => undefined,
   recency: (id, time) => access.recency(id, time), protected: (id, time) => access.protected(id, time, 1000),
   beginEviction: () => () => {}, evicted: ids => { evicted.push(...ids); },
  });
  expect(evicted).toEqual([second.id]);
 } finally { await rm(state, { recursive: true, force: true }); }
});

it('flushes touches on close, guards the crash window and fails closed on ambiguous timestamps', async () => {
 const state = await mkdtemp(path.join(tmpdir(), 'preview-cache-restart-'));
 try {
  const id = 'render-00000000-0000-4000-8000-000000000001';
  const build = path.join(state, 'builds', id);
  await mkdir(build, { recursive: true });
  await writeFile(path.join(build, 'fixture'), '');
  vi.useFakeTimers({ toFake: ['Date', 'performance'] });
  const grace = 5 * 60_000;
  const access = new PreviewCacheAccess(state);
  await access.use(id);
  const original = (await stat(build)).mtimeMs;
  vi.advanceTimersByTime(29_000);
  await access.use(id);
  const lastHit = Date.now();
  expect((await stat(build)).mtimeMs).toBe(original);
  vi.advanceTimersByTime(grace - 1);
  const unclean = new PreviewCacheAccess(state);
  expect(unclean.protected(id, original, grace)).toBe(true);
  await access.close();
  const flushed = (await stat(build)).mtimeMs;
  expect(Math.abs(flushed - lastHit)).toBeLessThan(1);
  const restarted = new PreviewCacheAccess(state);
  await restarted.prepare();
  expect(restarted.protected(id, flushed, grace)).toBe(true);
  vi.advanceTimersByTime(grace + 31_000);
  expect(restarted.protected(id, flushed, grace)).toBe(false);
  expect(restarted.protected(id, 0, grace)).toBe(true);
  await utimes(build, new Date(Date.now() + grace), new Date(Date.now() + grace));
  expect(restarted.protected(id, (await stat(build)).mtimeMs, grace)).toBe(true);
 } finally { await rm(state, { recursive: true, force: true }); }
});

it('protects a recent access across a ten-minute wall jump, with a full conservative startup grace', async () => {
 const state = await mkdtemp(path.join(tmpdir(), 'preview-cache-clock-jump-'));
 try {
  const build = await cacheBuild(state, 21);
  const initial = new PreviewCacheAccess(state);
  await initial.use(build.id);
  await initial.close();
  const persisted = (await stat(build.build)).mtimeMs;
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
  const restarting = new PreviewCacheAccess(state);
  await restarting.prepare();
  expect(restarting.protected(build.id, persisted, 300_000)).toBe(true);
 } finally { vi.restoreAllMocks(); await rm(state, { recursive: true, force: true }); }
});

it('marks persistence uncertain if the durable touch fails and protects on the next startup', async () => {
 const state = await mkdtemp(path.join(tmpdir(), 'preview-cache-touch-failure-'));
 try {
  const build = await cacheBuild(state, 22);
  touchFailure.mockReturnValueOnce(true).mockReturnValueOnce(true);
  const initial = new PreviewCacheAccess(state);
  await initial.use(build.id);
  await initial.close();
  const diskTime = (await stat(build.build)).mtimeMs;
  const restarting = new PreviewCacheAccess(state);
  await restarting.prepare();
  expect(restarting.protected(build.id, diskTime, 300_000)).toBe(true);
 } finally { touchFailure.mockReset(); await rm(state, { recursive: true, force: true }); }
});

it('does not trust a stale clean marker after a run with transient EROFS', async () => {
 const state = await mkdtemp(path.join(tmpdir(), 'preview-cache-read-only-'));
 try {
  const build = await cacheBuild(state, 23);
  const baseline = new PreviewCacheAccess(state);
  await baseline.prepare();
  await baseline.close();
  const filename = path.join(state, '.preview-clock.json');
  const oldMarker = await readFile(filename, 'utf8');
  expect(JSON.parse(oldMarker)).toMatchObject({ clean: true });
  clockFailure.mockReturnValue(true);
  touchFailure.mockReturnValue(true);
  const readOnly = new PreviewCacheAccess(state);
  await readOnly.use(build.id);
  expect(readOnly.maySweep).toBe(false);
  await readOnly.close();
  expect(await readFile(filename, 'utf8')).toBe(oldMarker);
  expect((await stat(build.build)).mtimeMs).toBe(old.getTime());
  vi.useFakeTimers({ toFake: ['Date', 'performance'] });
  clockFailure.mockReset();
  touchFailure.mockReset();
  const next = new PreviewCacheAccess(state);
  await next.prepare();
  expect(next.maySweep).toBe(true);
  vi.advanceTimersByTime(300_000 - 1);
  expect(next.protected(build.id, old.getTime(), 300_000)).toBe(true);
  vi.advanceTimersByTime(2);
  expect(next.protected(build.id, old.getTime(), 300_000)).toBe(false);
 } finally { clockFailure.mockReset(); touchFailure.mockReset(); await rm(state, { recursive: true, force: true }); }
});
