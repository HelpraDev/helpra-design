import type { ExternalEditorFixture, FixtureRole } from './external-editor.js';

export async function externalMcp(fixture: ExternalEditorFixture, role: FixtureRole) {
  const bearer = fixture.bearer(role);
  return { ...await openExternalMcp(fixture, bearer.headers.Authorization), revoke: bearer.revoke };
}

export async function openExternalMcp(fixture: ExternalEditorFixture, authorization: string) {
  const headers = { Authorization: authorization, Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': '2025-06-18' };
  let nextId = 1;
  const start = await fixture.raw('/mcp', headers, 'POST', { jsonrpc: '2.0', id: nextId++, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'external-test', version: '1' } } });
  const sessionId = start.headers['mcp-session-id'];
  if (start.status !== 200 || typeof sessionId !== 'string') throw new Error(`MCP initialization failed (${start.status})`);
  const session = { ...headers, 'MCP-Session-Id': sessionId };
  await fixture.raw('/mcp', session, 'POST', { jsonrpc: '2.0', method: 'notifications/initialized' });
  const request = (method: string, params?: unknown) => fixture.raw('/mcp', session, 'POST',
    { jsonrpc: '2.0', id: nextId++, method, params });
  const call = async (name: string, args: unknown) => {
    const response = await request('tools/call', { name, arguments: args });
    const json = JSON.parse(response.body) as { result: { content: { type: string; text: string }[] } };
    const envelope = json.result?.content[0]?.text;
    if (!envelope) throw new Error(`MCP ${name} returned ${response.status}: ${response.body.slice(0, 300)}`);
    return JSON.parse(envelope) as { ok: boolean; data?: unknown; error?: { code: string } };
  };
  return { request, call, headers: session };
}
