import { expect, it, vi } from 'vitest';
import { compareComment } from '../../src/review/comparison.js';
import { DesignError } from '../../src/contracts/common.js';
import type { CaptureRef, RenderRecord } from '../../src/contracts/render.js';
import type { Thread } from '../../src/contracts/review.js';

const viewport = { width: 640, height: 480 }, rect = { x: 3, y: 9, width: 22, height: 19 };
const observed = { contentRevision: 'before', renderId: 'before-render', theme: 'dark' as const, scenario: 'busy', viewport, scroll: { x: 0, y: 0 } };
const original: CaptureRef = { ...observed, artboardId: 'frame', id: 'original', rect, sha256: 'hash', mimeType: 'image/png',
  width: rect.width, height: rect.height, scale: 1, mode: 'scenario-replay', reproducible: true, warnings: [], resource: { id: 'original', url: '/api/resources/original' } };
const thread = { id: 'thread', projectId: 'project', observed, target: { kind: 'region', projectId: 'project', artboardId: 'frame', rect }, originalCapture: original } as Thread;
const render: RenderRecord = { ...observed, rendererVersion: '1', dependencyDigest: 'digest', channelId: 'channel', diagnostics: [], createdAt: new Date().toISOString(), renderId: 'now', contentRevision: 'after', artboardId: 'frame', workingCopyId: 'wc', projectId: 'project', status: 'ready' };
const current = { ...original, renderId: 'now', contentRevision: 'after', id: 'current' };
function ports() {
  return { original: vi.fn(async () => original), render: vi.fn(async () => render),
    resolve: vi.fn(async () => ({ status: 'exact' as const, renderId: 'now', anchor: thread.target, rect })), capture: vi.fn(async () => current) };
}
it('only advertises modes for two actual images of the requested scene', async () => {
  const p = ports();
  const result = await compareComment(p, 'wc', thread, 'after');
  expect(result.comparison).toMatchObject({ originalAttachmentId: 'original', originalAvailable: true, currentRenderId: 'now', currentAvailable: true, anchorResolved: true,
    viewModes: ['side_by_side', 'swipe', 'onion_skin'] });
  expect(result.comparison.warningCode).toBeUndefined();
  expect(p.render).toHaveBeenCalledWith(expect.objectContaining({ theme: 'dark', scenario: 'busy', viewport, contentRevision: 'after' }));
  expect(result.current).toEqual(current);
  expect(result.original).toEqual(original);
});
it('never recreates missing originals or captures the last known coordinates', async () => {
  const p = ports();
  p.original.mockRejectedValue(new DesignError('original_capture_unavailable', 'Missing attachment'));
  const missing = await compareComment(p, 'wc', thread, 'after');
  expect(missing.original).toBeUndefined();
  expect(missing.comparison).toMatchObject({ originalAvailable: false, currentAvailable: true, warningCode: 'missing_original_snapshot', viewModes: [] });
  for (const status of ['missing', 'candidate', 'ambiguous'] as const) {
    const q = ports();
    const result = await compareComment({ ...q, resolve: async () => ({ status, renderId: 'now', anchor: thread.target }) }, 'wc', thread, 'after');
    expect(result.comparison).toMatchObject({ originalAvailable: true, anchorResolved: false, currentAvailable: false, warningCode: 'unresolved_anchor', viewModes: [] });
    expect(q.capture).not.toHaveBeenCalled();
  }
});
it('reports unavailable bytes, stale renders and wrong-scene receipts honestly', async () => {
  const p = ports();
  for (const override of [{ status: 'stale' as const }, { scenario: 'other' }, { workingCopyId: 'other' }, { contentRevision: 'previous' }]) {
    const result = await compareComment({ ...p, render: async () => ({ ...render, ...override }) }, 'wc', thread, 'after');
    expect(result.comparison).toMatchObject({ currentAvailable: false, anchorResolved: false, warningCode: 'render_unavailable', viewModes: [] });
    expect(p.resolve).not.toHaveBeenCalled();
  }
  p.capture.mockRejectedValue(new DesignError('capture_unavailable', 'No bytes'));
  const missing = await compareComment(p, 'wc', thread, 'after');
  expect(missing.comparison).toMatchObject({ anchorResolved: true, currentAvailable: false, warningCode: 'render_unavailable', viewModes: [] });
});

it('captures a scrolled region and rejects a receipt that does not cover it', async () => {
  const p = ports();
  const scrolled = { ...rect, y: viewport.height + 50 };
  const compared = { ...thread, target: { ...thread.target, rect: scrolled } };
  p.resolve.mockResolvedValue({ status: 'exact', renderId: render.renderId, anchor: compared.target, rect: scrolled });
  p.capture.mockResolvedValueOnce({ ...current, rect: scrolled });
  const good = await compareComment(p, 'wc', compared, 'after');
  expect(p.resolve).toHaveBeenCalledWith('wc', compared, render.renderId);
  expect(p.capture).toHaveBeenCalledWith({ workingCopyId: 'wc', renderId: render.renderId, rect: scrolled, scale: 1 });
  expect(good.comparison.currentAvailable).toBe(true);
  const result = await compareComment(p, 'wc', compared, 'after');
  expect(result.original).toEqual(original);
  expect(result.comparison).toMatchObject({ anchorResolved: true, originalAvailable: true, currentAvailable: false,
    warningCode: 'render_unavailable', viewModes: [] });
});
