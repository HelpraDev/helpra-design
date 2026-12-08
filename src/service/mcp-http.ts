import type { IncomingMessage, ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { DesignError } from '../contracts/common.js';
import type { OperationActor, OperationDispatcher } from '../contracts/operations.js';
import type { GuideBundle } from '../contracts/guide.types.js';
import type { ResourceData } from '../contracts/render.js';
import { authenticateMcp } from './mcp-auth.js';
import { createMcpServer } from './mcp.js';
import { externalResult } from './remote-results.js';
import { failure } from './results.js';

export function createMcpHandler(options: { token: string; agentToken: string; publisherToken?: string; operations: OperationDispatcher; readResource(id: string): Promise<ResourceData>; readGuide(): Promise<GuideBundle>; authorize?: (request: IncomingMessage, url: URL) => Promise<OperationActor> }) {
 return async (request: IncomingMessage, response: ServerResponse, url: URL, readBody: () => Promise<unknown>): Promise<void> => {
  const actor = options.authorize ? await options.authorize(request, url) : authenticateMcp(request, url, options);
  if (request.method !== 'POST') { response.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' }); response.end(); return; }
  const server = createMcpServer({
   guide: async () => { try { return await options.readGuide(); } catch (error) { const result = externalResult(failure(error)); if (!result.ok) throw new DesignError(result.error.code, result.error.message); throw error; } },
   listOperations: async () => options.operations.listOperations(actor),
   execute: (name, input, signal) => options.operations.execute(name, input, { ...actor, signal }),
   resource: async id => { try { return await options.readResource(id); } catch (error) { const result = externalResult(failure(error)); if (!result.ok) throw new DesignError(result.error.code, result.error.message); throw error; } },
  }, { stateless: true });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try { const parsed = await readBody(); await server.connect(transport); await transport.handleRequest(request, response, parsed); }
  finally { await server.close(); await transport.close(); }
 };
}
