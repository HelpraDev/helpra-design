import { get } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { openExternalMcp } from '../fixtures/external-mcp.js';
import { controlHost } from '../fixtures/external-network.js';
import { bearer, issuePat } from '../fixtures/external-oauth.js';

type McpSession = Awaited<ReturnType<typeof openExternalMcp>>;

function holdEventStream(fixture: ExternalEditorFixture, session: McpSession): Promise<() => void> {
  return new Promise((resolve, reject) => {
    const request = get({ hostname: '127.0.0.1', port: fixture.controlPort, path: '/mcp',
      headers: { ...session.headers, Host: controlHost, Accept: 'text/event-stream' },
    }, response => {
      response.resume();
      if (response.statusCode !== 200) reject(new Error(`Could not open MCP event stream (${response.statusCode}).`));
      else resolve(() => response.destroy());
    });
    request.once('error', reject);
    request.setTimeout(25_000, () => request.destroy(new Error('MCP event stream timed out.')));
  });
}

describe('external MCP session capacity', () => {
  let fixture: ExternalEditorFixture;
  beforeEach(async () => { fixture = await externalEditorFixture(); });
  afterEach(async () => { await fixture?.close(); });

  it('accepts repeated reconnects without DELETE and evicts the least recently used idle session', async () => {
    const pat = await issuePat(fixture, await fixture.session('client'));
    const open = () => openExternalMcp(fixture, bearer(pat.secret).Authorization);
    const first = await open();
    for (let reconnect = 0; reconnect < 32; reconnect++) await open();
    expect((await first.request('tools/list')).status).toBe(404);

    const reused = await open();
    const olderIdle = await open();
    for (let index = 0; index < 6; index++) await open();
    expect((await reused.request('tools/list')).status).toBe(200);

    const newest = await open();
    expect((await olderIdle.request('tools/list')).status).toBe(404);
    expect((await reused.request('tools/list')).status).toBe(200);
    expect((await newest.request('tools/list')).status).toBe(200);
  });

  it('keeps other accounts and stateless calls available while an account has eight live streams', async () => {
    const owner = await fixture.session('designer');
    const authorization = bearer((await issuePat(fixture, owner, 'Capacity fixture')).secret).Authorization;
    const secondCredential = bearer((await issuePat(fixture, owner, 'Same owner')).secret).Authorization;
    const otherOwner = bearer((await issuePat(fixture, await fixture.session('admin'))).secret).Authorization;
    const closeStreams: Array<() => void> = [];
    try {
      const first = await openExternalMcp(fixture, authorization);
      closeStreams.push(await holdEventStream(fixture, first));
      for (let index = 1; index < 8; index++) {
        const session = await openExternalMcp(fixture, authorization);
        closeStreams.push(await holdEventStream(fixture, session));
      }
      const rejected = () => openExternalMcp(fixture, secondCredential);
      await expect(rejected().then(() => 'accepted')).rejects.toThrow('MCP initialization failed (429)');

      const independent = await openExternalMcp(fixture, otherOwner);
      expect((await independent.request('tools/list')).status).toBe(200);
      const stateless = await fixture.raw('/mcp', { Authorization: secondCredential,
        Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18',
      }, 'POST', { jsonrpc: '2.0', id: 7, method: 'tools/list' });
      expect(stateless.status).toBe(200);
      expect(stateless.headers['mcp-session-id']).toBeUndefined();
      expect(JSON.parse(stateless.body)).toMatchObject({ id: 7, result: { tools: expect.arrayContaining([
        expect.objectContaining({ name: 'design_list_projects' }),
      ]) } });

      closeStreams.shift()?.();
      await vi.waitFor(async () => {
        await openExternalMcp(fixture, secondCredential);
      });
      expect((await first.request('tools/list')).status).toBe(404);
      expect((await independent.request('tools/list')).status).toBe(200);
    } finally {
      closeStreams.forEach(close => close());
    }
  });

  it('expires sessions after 20 minutes of inactivity and restarts the idle period on use', async () => {
    const pat = await issuePat(fixture, await fixture.session('developer'));
    const authorization = bearer(pat.secret).Authorization;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const idle = await openExternalMcp(fixture, authorization);
      const used = await openExternalMcp(fixture, authorization);
      await vi.advanceTimersByTimeAsync(19 * 60_000);
      expect((await used.request('tools/list')).status).toBe(200);
      await vi.advanceTimersByTimeAsync(60_000);
      expect((await idle.request('tools/list')).status).toBe(404);
      expect((await used.request('tools/list')).status).toBe(200);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect((await used.request('tools/list')).status).toBe(404);
    } finally { vi.useRealTimers(); }
  });
});
