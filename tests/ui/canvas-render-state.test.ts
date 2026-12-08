import { expect, test } from 'vitest';
import type { RenderRecord } from '../../src/contracts/render.js';
import { reconcileDisplayedFrame, type FramePresentation, type FrameRender } from '../../src/ui/canvas-render-state.js';
import { previewCandidate } from '../../src/ui/buffered-preview-state.js';
import { render } from '../review/fixture.js';

const first = { ...render(), previewUrl: 'http://preview.invalid/first' };
const ready = (record: RenderRecord): FrameRender => ({ status: 'ready', record });
const presented = (record: RenderRecord): FramePresentation => ({ record, recovered: false });

test('revalidation keeps the live channel while retaining verification of the newer snapshot', () => {
 const after = { ...first, ...render('render_after', 'new revision'), previewUrl: 'http://preview.invalid/after' };
 const expired = new WeakSet<RenderRecord>();
 const retained = reconcileDisplayedFrame(presented(first), ready(after), expired);
 expect(retained?.record).toBe(first);
 expect(retained?.verifiedRecord).toBe(after);

 const newer = { ...after, contentRevision: 'latest revision' };
 const queued = reconcileDisplayedFrame(presented(first), { status: 'loading' }, expired);
 expect(queued).toEqual({ status: 'loading', record: first });
 expect(reconcileDisplayedFrame(presented(first), ready(newer), expired)).toEqual({
  status: 'ready', record: first, verifiedRecord: newer,
 });
});

test('a changed content digest, changed scene, visibility change or expired grant needs a different document', () => {
 const after = { ...first, renderId: 'render_after', channelId: 'after' };
 const expired = new WeakSet<RenderRecord>();
 for (const next of [
  { ...after, dependencyDigest: 'changed' },
  { ...after, theme: 'dark' },
  { ...after, viewport: { width: 100, height: 100 } },
  { ...after, visibilityVersion: 2 },
 ]) {
  const replacement = ready(next);
  expect(reconcileDisplayedFrame(presented(first), replacement, expired)).toEqual({
   status: 'ready', record: first, stagingRecord: next,
  });
 }
 const failed: FrameRender = { status: 'error', error: 'new document failed' };
 expect(reconcileDisplayedFrame(presented(first), failed, expired)).toEqual({ ...failed, record: first });
 expired.add(first);
 const refreshed = ready(after);
 expect(reconcileDisplayedFrame(presented(first), refreshed, expired)).toBe(refreshed);
 expect(reconcileDisplayedFrame(presented(first), failed, expired)).toBe(failed);
});

test.each<FrameRender>([{ status: 'loading' }, { status: 'error', error: 'Next revision failed' }])(
 'accepts a ready recovery independently of the next revision ($status)', next => {
  const recovered = { ...first, renderId: 'render_recovered', channelId: 'recovered' };
  const expired = new WeakSet([first]);
  const accepted = { record: recovered, recovered: true };
  expect(reconcileDisplayedFrame(accepted, next, expired)).toEqual(ready(recovered));
  expect(reconcileDisplayedFrame(accepted, ready(first), expired)).toEqual(ready(recovered));
  const newer = ready({ ...recovered, contentRevision: 'new revision', dependencyDigest: 'changed' });
  expect(reconcileDisplayedFrame(accepted, newer, expired)).toEqual({
   ...ready(recovered), stagingRecord: newer.record,
  });
 });

test('a superseded staging record cannot take ownership of the visible document or its recovery', () => {
 const expired = new WeakSet<RenderRecord>();
 const middle = { ...first, renderId: 'render_middle', channelId: 'middle', dependencyDigest: 'changed' };
 const recovered = { ...first, renderId: 'render_recovered', channelId: 'recovered' };
 const recovery = { previous: first, record: recovered };
 const staged = reconcileDisplayedFrame(presented(first), ready(middle), expired);
 expect(staged?.record).toBe(first);
 expect(staged?.stagingRecord).toBe(middle);
 expect(previewCandidate(middle, first, recovery, false, false)?.record).toBe(recovered);
 const newest = reconcileDisplayedFrame(presented(first), { status: 'loading' }, expired);
 expect(newest).toEqual({ status: 'loading', record: first });
 expect(previewCandidate(first, first, recovery, false, false)?.record).toBe(recovered);
 expect(previewCandidate(middle, middle, recovery, false, false)).toBeUndefined();
});

test('a staged recovery respects the pointer reveal hold and remains ready to reveal after release', () => {
 const replacement = { ...first, renderId: 'render_recovered', channelId: 'recovered' };
 const recovery = { previous: first, record: replacement };
 expect(previewCandidate(first, first, recovery, false, true)).toEqual({
  record: replacement, recovery, holdReveal: true,
 });
 expect(previewCandidate(first, first, recovery, false, false)).toEqual({
  record: replacement, recovery, holdReveal: false,
 });
});
