import { afterEach, expect, it, vi } from 'vitest';
import { ExternalRequestScope } from '../../src/ui/external/session-transport.js';

afterEach(() => vi.unstubAllGlobals());

it('retires pending protected responses after the server reports a stale CSRF token', async () => {
  const change = vi.fn();
  const scope = new ExternalRequestScope('current-csrf', change);
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
    if (url === '/pending') return new Promise<never>((_, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });
    return Promise.resolve(url === '/changed'
      ? new Response(null, { status: 403, headers: { 'X-Helpra-Session-Refresh': 'csrf' } })
      : new Response(null, { status: 200 }));
  }));
  const pending = expect(scope.fetch('/pending', {})).rejects.toMatchObject({ name: 'AbortError' });
  expect((await scope.fetch('/changed', {})).status).toBe(403);
  await pending;
  expect(change).toHaveBeenCalledExactlyOnceWith('changed');
  await expect(scope.fetch('/protected', {})).rejects.toMatchObject({ name: 'AbortError' });
  scope.confirm('another-generation');
  await expect(scope.fetch('/protected', {})).rejects.toMatchObject({ name: 'AbortError' });
  scope.confirm('current-csrf');
  expect((await scope.fetch('/protected', {})).status).toBe(200);
});
