import { afterEach, expect, test, vi } from 'vitest';
import { identifyBrowserClient } from '../../src/ui/identifyBrowserClient.js';

afterEach(() => vi.unstubAllGlobals());

const unauthorized = () => Response.json({
  ok: false, error: { code: 'unauthorized', message: 'Access denied' },
}, { status: 401 });

test.each(['trusted_local', 'electron_embed'] as const)('a stale token falls back to anonymous %s identity', async authMode => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) =>
    new Headers(init?.headers).has('Authorization') ? unauthorized() : Response.json({
      ok: true, data: { actor: 'human', mode: 'local', authMode, previewOrigin: 'http://127.0.0.1:4311', operations: [] },
    }),
  );
  vi.stubGlobal('fetch', fetch);
  const client = await identifyBrowserClient('stale', 'http://127.0.0.1:4310', new AbortController().signal);
  expect(client.identity?.authMode).toBe(authMode);
  expect(fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get('Authorization'))).toEqual(['Bearer stale', null]);
});

test.each(['http://127.0.0.1:4310', 'https://remote.example'])('an unauthorized session remains rejected at %s', async origin => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(unauthorized());
  vi.stubGlobal('fetch', fetch);
  await expect(identifyBrowserClient('stale', origin, new AbortController().signal)).rejects.toMatchObject({ status: 401 });
  expect(fetch).toHaveBeenCalledTimes(origin.startsWith('https:') ? 1 : 2);
});
