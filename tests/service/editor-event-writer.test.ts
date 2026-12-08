import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { expect, it, vi } from 'vitest';
import { EditorEventWriter, editorDrainTimeoutMs } from '../../src/service/editor-event-writer.js';
import { GitEventPublisher } from '../../src/service/git-event-publisher.js';

it('ends a non-draining response and releases the blocked write', async () => {
  vi.useFakeTimers();
  const response = new ServerResponse(new IncomingMessage(new Socket()));
  const write = vi.spyOn(response, 'write').mockReturnValue(false);
  const destroy = vi.spyOn(response, 'destroy');
  const writer = new EditorEventWriter(response);
  try {
    const blocked = writer.write('data: blocked\n\n');
    await vi.advanceTimersByTimeAsync(editorDrainTimeoutMs - 1);
    expect(write).toHaveBeenCalledOnce();
    expect(destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await blocked;
    expect(destroy).toHaveBeenCalledOnce();
    expect(response.listenerCount('drain')).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('coalesces queued Git updates while the initial generation is blocked', async () => {
  const response = new ServerResponse(new IncomingMessage(new Socket()));
  const write = vi.spyOn(response, 'write').mockReturnValue(true);
  const writer = new EditorEventWriter(response);
  let unblock = () => {};
  const publisher = new GitEventPublisher(response, writer, {
    snapshot: () => new Promise<boolean>(resolve => { unblock = () => resolve(true); }),
    project: async event => event,
    onError: error => { throw error; },
  });
  publisher.start();
  for (let seq = 1; seq <= 8000; seq++) publisher.add({
    type: 'git-sync-state', target: 'system', targetId: 'fixture', view: null, seq,
  });
  expect(write).not.toHaveBeenCalled();
  unblock();
  await expect.poll(() => write.mock.calls.length).toBe(1);
  expect(write.mock.calls[0]?.[0]).toContain('"seq":8000');
});
