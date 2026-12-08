import { afterEach, expect, it, vi } from 'vitest';
import { fullscreenPlayLoadTimeoutMs, popFullscreenPlayHistory, startFullscreenPlayDeadline } from '../../src/ui/fullscreenPlayState.js';

afterEach(() => vi.useRealTimers());

it('expires a fullscreen request that never reaches iframe load', () => {
  vi.useFakeTimers();
  const onTimeout = vi.fn();
  startFullscreenPlayDeadline(onTimeout);
  vi.advanceTimersByTime(fullscreenPlayLoadTimeoutMs - 1);
  expect(onTimeout).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(onTimeout).toHaveBeenCalledOnce();
});

it('cancels the fullscreen deadline when the request settles or the viewer closes', () => {
  vi.useFakeTimers();
  const onTimeout = vi.fn();
  const cancel = startFullscreenPlayDeadline(onTimeout);
  cancel();
  vi.advanceTimersByTime(fullscreenPlayLoadTimeoutMs);
  expect(onTimeout).not.toHaveBeenCalled();
});

it('skips deleted fullscreen history and keeps the earlier entries when going back', () => {
  const history = ['first', 'second', 'deleted', 'also-deleted'];
  expect(popFullscreenPlayHistory(history, { first: 'First', second: 'Second' }))
    .toEqual({ target: 'second', remaining: ['first'] });
  expect(popFullscreenPlayHistory(history, { current: 'Current' }))
    .toEqual({ target: undefined, remaining: [] });
});
