import { expect, it } from 'vitest';
import { SessionResources } from '../../src/ui/external/resource-cache.js';
import { creationBranch } from '../../src/ui/useGitCreationSource.js';
import { gate } from '../e2e/startup-splash-helpers.js';

it('aborts an unused Git read, keeps shared reads alive, and ignores a late result after changing selection', async () => {
  const resources = new SessionResources();
  const branch = 'folders/old';
  const releaseFirst = resources.subscribe(branch, () => {}, true);
  const releaseSecond = resources.subscribe(branch, () => {}, true);
  const started = gate();
  const delayed = gate();
  let requestSignal: AbortSignal | undefined;
  const task = resources.refresh(branch, signal => {
    requestSignal = signal;
    started.release();
    return delayed.pending.then(() => 'outdated');
  });
  await started.pending;
  releaseFirst();
  await Promise.resolve();
  expect(requestSignal?.aborted).toBe(false);
  releaseSecond();
  await Promise.resolve();
  expect(requestSignal?.aborted).toBe(true);

  await resources.refresh('folders/current', async () => 'current');
  await resources.refresh(branch, async () => 'reselected');
  delayed.release();
  await task;
  expect(resources.get(branch)?.data).toBe('reselected');
  expect(resources.get('folders/current')?.data).toBe('current');
});

it('selects the first branch only when the provider confirms an empty repository', () => {
  const repository = { id: '20', path: 'alpha/design-b', defaultBranch: null, archived: false, permission: 'write' } as const;
  expect(creationBranch(undefined, repository, undefined)).toBe('');
  expect(creationBranch(undefined, repository, { items: [], nextPage: null })).toBe('');
  expect(creationBranch(undefined, repository, { items: [], nextPage: null, emptyBranch: 'main' })).toBe('main');
  expect(creationBranch('next/release', { ...repository, defaultBranch: 'main' }, undefined)).toBe('next/release');
});
