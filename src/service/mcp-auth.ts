import type { IncomingMessage } from 'node:http';
import { DesignError } from '../contracts/common.js';
import type { OperationActor } from '../contracts/operations.js';
import { authenticate, equal } from './security.js';

export interface McpCredentials { token: string; agentToken: string; publisherToken?: string }
export const stdioBridgeHeader = 'x-helpra-design-stdio';

export function authenticateMcp(request: IncomingMessage, url: URL, options: McpCredentials): OperationActor {
 if (url.search) throw new DesignError('invalid_input', 'MCP query parameters are not supported');
 if (url.pathname === '/mcp') {
  const actor = authenticate(request, options.token, options.agentToken, 'server', options.publisherToken);
  if (actor.kind !== 'agent') throw new DesignError('unauthorized', 'MCP agent credential required');
  return { ...actor, channel: 'mcp' };
 }
 if (!url.pathname.startsWith('/mcp/a/')) throw new DesignError('unauthorized', 'MCP agent credential required');
 const capability = url.pathname.slice('/mcp/a/'.length);
 if (!/^[A-Za-z0-9_-]+$/.test(capability) || !equal(capability, options.agentToken) && !(options.publisherToken && equal(capability, options.publisherToken))) throw new DesignError('unauthorized', 'MCP agent credential required');
 if (request.headers.authorization !== undefined) {
  authenticate(request, options.token, options.agentToken, 'server', options.publisherToken);
  if (!equal(request.headers.authorization, 'Bearer ' + capability)) throw new DesignError('unauthorized', 'MCP agent credential required');
 }
 return { kind: 'agent', trustedLocal: false, channel: 'mcp', ...(options.publisherToken && equal(capability, options.publisherToken) ? { canPublish: true } : {}) };
}
