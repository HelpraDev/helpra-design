import { afterEach, expect, it, vi } from 'vitest';
import { withCommentDeadline } from '../../src/ui/commentDeadline.js';

afterEach(() => vi.useRealTimers());

it('releases the pending task even when a browser operation does not observe cancellation', async () => {
  vi.useFakeTimers();
  let requestSignal: AbortSignal | undefined;
  const stalled = withCommentDeadline(100, signal => {
    requestSignal = signal;
    return new Promise(() => {});
  });
  const rejected = expect(stalled).rejects.toMatchObject({ name: 'TimeoutError' });
  await vi.advanceTimersByTimeAsync(100);
  await rejected;
  expect(requestSignal?.aborted).toBe(true);
});

it('cancels immediately when the attachment composer unmounts', async () => {
  const lifecycle = new AbortController();
  const stalled = withCommentDeadline(100, () => new Promise(() => {}), lifecycle.signal);
  const rejected = expect(stalled).rejects.toMatchObject({ name: 'AbortError' });
  lifecycle.abort();
  await rejected;
});
