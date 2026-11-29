import { expect, test } from 'vitest';
import { createWorkingCopyMutationQueue } from '../../src/ui/workingCopyMutations.js';

test('working-copy writes run FIFO using the revision accepted by their predecessor', async () => {
  let revision = 'initial';
  const calls: string[] = [];
  let release = () => {};
  const hold = new Promise<void>(resolve => { release = resolve; });
  const enqueue = createWorkingCopyMutationQueue(() => revision, async () => {});
  const jobs = ['desktop', 'mobile', 'modal', 'desktop', 'radius', 'fill'].map(next => enqueue(async expectedRevision => {
    calls.push(expectedRevision);
    if (expectedRevision === 'initial') await hold;
    revision = next;
  }));

  await Promise.resolve();
  expect(calls).toEqual(['initial']);
  release();
  await Promise.all(jobs);
  expect(calls).toEqual(['initial', 'desktop', 'mobile', 'modal', 'desktop', 'radius']);
  expect(revision).toBe('fill');
});

test('the queue finishes conflict recovery before releasing the next write', async () => {
  let revision = 'stale';
  const enqueue = createWorkingCopyMutationQueue(() => revision, async () => {
    await Promise.resolve();
    revision = 'recovered';
  });
  const failed = enqueue(async () => { throw new Error('Source changed'); });
  const next = enqueue(async expectedRevision => expectedRevision);
  await expect(failed).rejects.toThrow('Source changed');
  await expect(next).resolves.toBe('recovered');
});
