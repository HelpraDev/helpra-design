import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { DesignError } from '../contracts/common.js';
import type { GuideBundle } from '../contracts/guide.types.js';
import type { OperationActor, OperationDispatcher } from '../contracts/operations.js';
import type { ResourceData } from '../contracts/render.js';
import { createMcpServer } from './mcp.js';
import { externalResult } from './remote-results.js';
import { failure } from './results.js';

interface RemoteMcpOptions {
  authorize(request: IncomingMessage, url: URL): Promise<OperationActor>;
  operations: OperationDispatcher;
  readResource(id: string): Promise<ResourceData>;
  readGuide(): Promise<GuideBundle>;
}

export function createRemoteMcp(options: RemoteMcpOptions) {
  const sessions = new Map<string, { transport: StreamableHTTPServerTransport; principal: string }>();
  let initializing = 0;
  let closing = false;
  return {
    async handle(request: IncomingMessage, response: ServerResponse, url: URL, readBody: () => Promise<unknown>) {
      const actor = await options.authorize(request, url);
      const principal = createHash('sha256').update(request.headers.authorization ?? '').digest('hex');
      if (closing) throw new DesignError('service_unavailable', 'MCP server is shutting down');
      const id = request.headers['mcp-session-id'];
      if (id !== undefined) {
        const entry = typeof id === 'string' ? sessions.get(id) : undefined;
        if (!entry || entry.principal !== principal) { response.writeHead(404); response.end(); return; }
        await entry.transport.handleRequest(request, response, request.method === 'POST' ? await readBody() : undefined);
        return;
      }
      if (request.method !== 'POST') throw new DesignError('invalid_input', 'Initialize an MCP session with POST');
      if (sessions.size + initializing >= 32) throw new DesignError('resource_limit', 'MCP session capacity is full');
      initializing++;
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: sessionId => {
          if (!closing) sessions.set(sessionId, { transport, principal });
        },
        onsessionclosed: sessionId => { sessions.delete(sessionId); },
      });
      const server = createMcpServer({
        guide: () => safely(() => options.readGuide()),
        listOperations: async () => options.operations.listOperations(actor),
        execute: (name, input, signal) => options.operations.execute(name, input, { ...actor, signal }),
        resource: id => safely(() => options.readResource(id)),
      }, { stateless: false });
      try {
        const body = await readBody();
        if (closing) throw new DesignError('service_unavailable', 'MCP server is shutting down');
        await server.connect(transport);
        await transport.handleRequest(request, response, body);
      } finally {
        initializing--;
        if (!transport.sessionId || closing) await server.close();
      }
    },
    close() {
      closing = true;
      for (const { transport } of sessions.values()) void transport.close();
      sessions.clear();
    },
  };
}

async function safely<T>(read: () => Promise<T>): Promise<T> {
  try { return await read(); }
  catch (error) {
    const result = externalResult(failure(error));
    if (!result.ok) throw new DesignError(result.error.code, result.error.message);
    throw error;
  }
}
