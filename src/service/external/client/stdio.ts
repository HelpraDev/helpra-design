import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ErrorCode, InitializeResultSchema, isJSONRPCNotification, isJSONRPCRequest, JSONRPCResponseSchema,
  type JSONRPCMessage, type JSONRPCRequest } from '@modelcontextprotocol/sdk/types.js';
import { DesignError } from '../../../contracts/design-error.js';
import { resourcePaths } from '../../../contracts/external-credentials.js';
import { externalFetch } from './http.js';
import { missingCredential } from './credentials.js';
import { externalAccess } from './refresh.js';

export async function runExternalStdio(issuer: string, pat?: string): Promise<void> {
  const transport = new StdioServerTransport(undefined, undefined, { maxBufferSize: 16 * 1024 * 1024 });
  const controller = new AbortController();
  const route = resourcePaths.mcp;
  let protocol = '';
  let pending = 0;

  async function handle(message: JSONRPCRequest | Extract<JSONRPCMessage, { method: string }>) {
    const request = isJSONRPCRequest(message);
    if (!request && message.method === 'notifications/initialized') return;
    const token = pat ?? await externalAccess(issuer, 'mcp');
    const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json', ...(protocol ? { 'MCP-Protocol-Version': protocol } : {}) };
    const response = await externalFetch(issuer, route, { method: 'POST', headers, body: JSON.stringify(message) }, controller.signal, 120_000);
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) throw missingCredential();
      if (response.status === 403) throw new DesignError('forbidden', 'The server denied this MCP request.');
      throw new DesignError('service_unavailable', 'The Helpra Design server could not complete the MCP request.');
    }
    if (!request) { await response.body?.cancel(); return; }
    const reply = JSONRPCResponseSchema.safeParse(await response.json().catch(() => undefined));
    if (!reply.success || reply.data.id !== message.id) throw new DesignError('service_unavailable', 'The server returned an invalid MCP response.');
    if (message.method === 'initialize' && 'result' in reply.data) {
      const init = InitializeResultSchema.safeParse(reply.data.result);
      if (!init.success) throw new DesignError('service_unavailable', 'The server did not initialize MCP.');
      protocol = init.data.protocolVersion;
      const sessionId = response.headers.get('mcp-session-id');
      // Subsequent requests are stateless, so token rotation never changes credentials on an open HTTP session.
      if (sessionId) {
        const deletion = await externalFetch(issuer, route, { method: 'DELETE',
          headers: { ...headers, 'MCP-Session-Id': sessionId, 'MCP-Protocol-Version': protocol } }, controller.signal).catch(() => undefined);
        await deletion?.body?.cancel();
      }
    }
    await transport.send(reply.data);
  }

  async function report(message: JSONRPCMessage, error: unknown) {
    if (controller.signal.aborted || !isJSONRPCRequest(message)) return;
    await transport.send({ jsonrpc: '2.0', id: message.id, error: { code: ErrorCode.InternalError,
      message: error instanceof DesignError ? error.message : 'The Helpra Design MCP connection failed.' } });
  }

  transport.onmessage = message => {
    if (!isJSONRPCNotification(message) && !isJSONRPCRequest(message)) return;
    if (pending >= 16) {
      void report(message, new DesignError('resource_limit', 'Too many active MCP requests.')).catch(() => {});
      return;
    }
    pending++;
    void handle(message).catch(error => report(message, error)).finally(() => { pending--; }).catch(() => {});
  };
  transport.onerror = () => process.stderr.write('Helpra Design could not read an MCP message.\n');
  const close = () => {
    controller.abort();
    void transport.close();
  };
  transport.onclose = () => {
    controller.abort();
    process.off('SIGINT', close);
    process.off('SIGTERM', close);
    process.stdin.off('end', close);
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  process.stdin.once('end', close);
  await transport.start();
}
