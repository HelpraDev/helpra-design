import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { expect, it } from 'vitest';

it('isolates invalid IPC messages and continues processing requests on the same worker', async () => {
 const root = await mkdtemp(path.join(await realpath(tmpdir()), 'external-store-worker-'));
 const worker = new Worker(new URL('../../src/service/external/store-worker-entry.mjs', import.meta.url), {
  execArgv: [], workerData: { mode: 'local-git', workspaceRoot: root },
 });
 try {
  const message = async () => (await once(worker, 'message'))[0] as unknown;
  expect(await message()).toEqual({ type: 'ready' });
  const call = (request: unknown) => {
   const response = message();
   worker.postMessage(request);
   return response;
  };
  expect(await call({ id: 1, command: { type: 'access', input: { action: 'readPreviewAssetLease', leaseId: null } } }))
   .toEqual({ type: 'requestFailure', id: 1, code: 'external_store_unavailable' });
  expect(await call(null)).toEqual({ type: 'requestFailure', id: 0, code: 'external_store_unavailable' });
  expect(await call({ id: 2, command: { type: 'readInstance' } }))
   .toMatchObject({ type: 'result', id: 2, value: { instanceId: expect.any(String) } });
  const exited = once(worker, 'exit');
  worker.postMessage({ type: 'close' });
  expect(await exited).toEqual([0]);
 } finally {
  await worker.terminate();
  await rm(root, { recursive: true });
 }
});
