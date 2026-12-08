import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { openPreviewDeletion, previewCandidateVerifier, type PreviewDeleteRequest } from '../../src/render/preview-delete-backend.js';

const worker = vi.hoisted(() => ({
 answer: undefined as string | undefined,
 receive: undefined as undefined | (() => void),
 emit: undefined as undefined | ((event: string, error?: Error) => void),
 kill: vi.fn<(signal: string) => boolean>(),
 exitOnKill: true,
}));
vi.mock('node:child_process', () => ({
 fork() {
  const child = new EventEmitter();
  worker.emit = (event, error) => { child.emit(event, error); };
  worker.kill.mockImplementation(signal => {
   if (signal === 'SIGTERM') child.emit('error', new Error('Signal delivery failed'));
   if (signal === 'SIGKILL' && worker.exitOnKill) queueMicrotask(() => child.emit('exit'));
   return true;
  });
  return Object.assign(child, {
   pid: 413, connected: false, unref() {},
   kill: worker.kill,
   send(job: { id: number; action: string }, callback: (error: null) => void) {
    callback(null);
    if (job.action === 'ready') queueMicrotask(() => child.emit('message', { id: job.id }));
    else if (worker.answer) queueMicrotask(() => child.emit('message', { id: job.id, identity: worker.answer }));
    else worker.receive?.();
   },
  });
 },
}));

const stat = { dev: '1', ino: '2', changed: '3' };
const request: PreviewDeleteRequest = { parent: '/fixture', parentIdentity: stat, mount: '1', name: 'entry', expected: stat, directory: true };
afterEach(() => {
 vi.useRealTimers();
 worker.kill.mockClear();
 worker.exitOnKill = true;
 worker.receive = undefined;
 worker.answer = undefined;
});

it('escalates a failed SIGTERM on abort and waits for actual SIGKILL exit', async () => {
 vi.useFakeTimers();
 const backend = await openPreviewDeletion(undefined, request);
 const controller = new AbortController();
 worker.receive = () => controller.abort();
 await expect(backend.remove(request, controller.signal)).rejects.toThrow('native operation aborted');
 const completion = vi.fn();
 const closing = backend.close().then(completion);
 expect(worker.kill.mock.calls).toEqual([['SIGTERM']]);
 await vi.advanceTimersByTimeAsync(249);
 expect(completion).not.toHaveBeenCalled();
 await vi.advanceTimersByTimeAsync(2);
 await closing;
 expect(worker.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
});

it('keeps the namespace fenced after the close deadline until exit is confirmed', async () => {
 vi.useFakeTimers();
 worker.exitOnKill = false;
 const backend = await openPreviewDeletion(undefined, request);
 const closing = backend.close();
 await vi.advanceTimersByTimeAsync(1001);
 await closing;
 expect(worker.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
 await expect(openPreviewDeletion(undefined, request)).rejects.toThrow('previous native worker has not exited');
 worker.emit?.('exit');
 const next = await openPreviewDeletion(undefined, request);
 worker.emit?.('exit');
 await next.close();
});

it('starts a fresh verifier after a child exit while the deletion worker remains available', async () => {
 const deletion = await openPreviewDeletion(undefined, request);
 const exitDeletion = worker.emit;
 const verifier = previewCandidateVerifier(request.parent, new AbortController().signal);
 try {
  worker.receive = () => { worker.emit?.('exit'); };
  await expect(verifier.verify('first')).rejects.toThrow('worker exited');
  worker.answer = 'verified';
  expect(await verifier.verify('next')).toBe('verified');
  expect(await deletion.identify(request, new AbortController().signal)).toBe('verified');
 } finally {
  worker.emit?.('exit');
  exitDeletion?.('exit');
  await verifier.close();
  await deletion.close();
 }
});
