import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { submissionClockAhead } from '../../src/contracts/comment-submission.js';
import { DesignClient } from '../../src/ui/api.js';

const rewoundTime = Date.parse('2026-01-01T12:00:00.000Z');
const oldTime = rewoundTime + 20 * 60_000;
const schema = z.object({ refreshed: z.boolean() });

function advisory(serverTime: number) {
  return Response.json({
    ok: false, error: { code: submissionClockAhead, message: 'Browser clock ahead', details: { serverTime } },
  }, { status: 400 });
}

function refreshed(time: number) {
  return Response.json({ ok: true, data: { refreshed: true } }, {
    headers: { Date: new Date(time).toUTCString(), 'Cache-Control': 'no-store' },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('uses newer HTTP Date after a clock advisory and accepts a subsequent newer advisory', async () => {
  const client = new DesignClient('', 'https://editor.example.test');
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(advisory(oldTime))
    .mockResolvedValueOnce(refreshed(rewoundTime))
    .mockResolvedValueOnce(advisory(rewoundTime - 10_000));
  vi.stubGlobal('fetch', fetch);
  const monotonic = vi.spyOn(performance, 'now').mockReturnValue(100);

  await expect(client.operation('design_create_comment', {}, z.unknown())).rejects.toMatchObject({ code: submissionClockAhead });
  expect(client.serviceTime).toBe(oldTime);

  monotonic.mockReturnValue(600);
  await client.requestJson('/api/editor-target', { method: 'GET' }, schema);
  monotonic.mockReturnValue(900);
  expect(client.serviceTime).toBe(rewoundTime + 300);

  await expect(client.operation('design_create_comment', {}, z.unknown())).rejects.toMatchObject({ code: submissionClockAhead });
  monotonic.mockReturnValue(950);
  expect(client.serviceTime).toBe(rewoundTime - 10_000 + 50);
});

it('uses the successful no-store Date header while the JSON body is pending', async () => {
  const client = new DesignClient('', 'https://editor.example.test');
  const updated = refreshed(rewoundTime);
  let entered = () => {};
  const parsing = new Promise<void>(resolve => { entered = resolve; });
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const readBody = updated.json.bind(updated);
  vi.spyOn(updated, 'json').mockImplementation(async () => {
    entered();
    await held;
    return readBody();
  });
  vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(advisory(oldTime)).mockResolvedValueOnce(updated));
  const monotonic = vi.spyOn(performance, 'now').mockReturnValue(100);
  await expect(client.operation('design_create_comment', {}, z.unknown())).rejects.toMatchObject({ code: submissionClockAhead });

  monotonic.mockReturnValue(600);
  const pending = client.operation('design_list_comments', {}, schema);
  try {
    await parsing;
    monotonic.mockReturnValue(750);
    expect(client.serviceTime).toBe(rewoundTime + 150);
  } finally {
    release();
    await pending;
  }
});

it('keeps the last received sample when an earlier advisory finishes parsing later', async () => {
  const client = new DesignClient('', 'https://editor.example.test');
  const earlier = advisory(oldTime);
  let entered = () => {};
  const parsing = new Promise<void>(resolve => { entered = resolve; });
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const readBody = earlier.json.bind(earlier);
  vi.spyOn(earlier, 'json').mockImplementation(async () => {
    entered();
    await held;
    return readBody();
  });
  vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(earlier).mockResolvedValueOnce(refreshed(rewoundTime)));
  // Both response headers can arrive in the same performance.now tick.
  const monotonic = vi.spyOn(performance, 'now').mockReturnValue(100);

  const stale = expect(client.operation('design_create_comment', {}, z.unknown())).rejects.toMatchObject({ code: submissionClockAhead });
  try {
    await parsing;
    await client.requestJson('/api/editor-target', { method: 'GET' }, schema);
  } finally { release(); }
  await stale;
  monotonic.mockReturnValue(250);
  expect(client.serviceTime).toBe(rewoundTime + 150);
});
