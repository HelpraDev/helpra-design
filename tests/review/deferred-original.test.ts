import { rm } from 'node:fs/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DesignError } from '../../src/contracts/common.js';
import { createReviewService } from '../../src/review/index.js';
import { setup, type Fixture } from './fixture.js';

let f: Fixture;
beforeEach(async () => { f = await setup(); });
afterEach(async () => { await f.service.drainOriginals(); await rm(f.root, { recursive: true, force: true }); });

function request() {
  return { ...f.input, captureOriginal: true as const,
    target: { ...f.input.target, kind: 'region' as const, nodeId: undefined, rect: { x: 4, y: 8, width: 40, height: 20 } } };
}

it('commits the thread before replay and preserves a concurrent reply and its CAS version', async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const replay = vi.fn(async () => { await held; return f.captures.get('capture_one')!; });
  f.evidence.captureRegion = replay;
  try {
    const pending = await f.service.createThread(request(), 'human');
    expect(pending.originalCapturePending).toBe(true);
    const receipt = f.service.ensureOriginal('wc_one', pending);
    const reply = await f.service.replyThread({ workingCopyId: 'wc_one', threadId: pending.id, expectedThreadVersion: 1, body: 'Another tab' }, 'human');
    release();
    const saved = await receipt;
    expect(saved.originalCapturePending).toBeUndefined();
    expect(saved.originalCapture?.sha256).toBe(f.captures.get('capture_one')?.sha256);
    expect(saved.messages).toEqual(reply.messages);
    expect(saved.threadVersion).toBe(2);
    expect(replay).toHaveBeenCalledTimes(1);
  } finally { release(); }
});

it('recovers an interrupted original on demand after restarting the review service', async () => {
  f.evidence.captureRegion = async () => { throw new DesignError('capture_unavailable', 'Replay was interrupted'); };
  const pending = await f.service.createThread(request(), 'human');
  await f.service.drainOriginals();
  const restarted = createReviewService(f.workspace, { evidence: f.evidence });
  f.evidence.captureRegion = async () => f.captures.get('capture_one')!;
  const restored = await restarted.ensureOriginal('wc_one', await restarted.getThread('wc_one', pending.id));
  expect(restored.originalCapture?.sha256).toBe(f.captures.get('capture_one')?.sha256);
  expect(restored.threadVersion).toBe(1);
});

it('drains every original requested during a burst of more than eight comments', async () => {
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const replay = vi.fn(async () => { await held; return f.captures.get('capture_one')!; });
  f.evidence.captureRegion = replay;
  try {
    const threads = [];
    for (let index = 0; index < 12; index++) {
      threads.push(await f.service.createThread({ ...request(), body: `Queued comment ${index}` }, 'human'));
    }
    expect(threads.every(thread => thread.originalCapturePending)).toBe(true);
    expect(replay).toHaveBeenCalledTimes(1);
    release();
    await f.service.drainOriginals();
    expect(replay).toHaveBeenCalledTimes(threads.length);
    for (const thread of threads) {
      const saved = await f.service.getThread('wc_one', thread.id);
      expect(saved.originalCapturePending).toBeUndefined();
      expect(saved.originalCapture?.sha256).toBe(f.captures.get('capture_one')?.sha256);
    }
  } finally { release(); }
});

it('keeps deletion durable when a pending replay finishes', async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  f.evidence.captureRegion = async () => { await held; return f.captures.get('capture_one')!; };
  try {
    const thread = await f.service.createThread(request(), 'human');
    await f.service.deleteThread({ workingCopyId: 'wc_one', threadId: thread.id, expectedThreadVersion: 1 }, 'human');
    release();
    await f.service.drainOriginals();
    await expect(f.service.getThread('wc_one', thread.id)).rejects.toMatchObject({ code: 'missing_reference' });
  } finally { release(); }
});

it('rejects a requested region outside the observed document even without a click hint', async () => {
  const input = request();
  input.target.rect.y = 30000;
  await expect(f.service.createThread(input, 'human')).rejects.toMatchObject({ code: 'invalid_input' });
});
