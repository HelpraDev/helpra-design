import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import { pipeline } from 'node:stream';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { DesignError, type OperationResult } from '../contracts/common.js';
import { operationSchemas, type OperationActor, type OperationDescription, type OperationName } from '../contracts/operations.js';
import { publicationStatusInputSchema } from '../contracts/publication-status.schemas.js';
import { readPublicationJob } from '../publication/publish-status.js';
import { authenticateMcp } from './mcp-auth.js';
import { assertOrigin } from './security.js';
import { createMcpServer } from './mcp.js';
import { operationAllowed } from './operation-policy.js';
import { failure, statusFor } from './results.js';
import { externalResult } from './remote-results.js';
import { currentPublication } from './status-current.js';
import { createForwardCapacity, createStatusCapacity, installIngressGuard } from './status-capacity.js';
import type { PublicationGatewayOptions } from './publication-gateway.types.js';

const routeSchema = z.object({ method: z.string(), params: z.object({ name: z.string().optional() }).optional() });
// The SDK's ping checks this MCP endpoint, not the replaceable main service.
const localMethods = new Set(['initialize', 'notifications/initialized', 'ping', 'tools/list']);
const limit = 10 * 1024 * 1024, small = 64 * 1024;

function listOperations(actor: OperationActor): OperationDescription[] {
 return (Object.keys(operationSchemas) as OperationName[]).filter(name => operationAllowed(name, actor, 'server')).map(name => ({
  name, inputSchema: z.toJSONSchema(operationSchemas[name], { unrepresentable: 'any', io: 'input' }),
 }));
}

function unavailable(response: ServerResponse, error: unknown): void {
 if (response.destroyed || response.headersSent) { response.destroy(); return; }
 const result = externalResult(failure(error));
 const status = result.ok ? 503 : statusFor(result.error.code);
 response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
 response.end(JSON.stringify(result));
}

async function local(requestBody: unknown, requestMessage: IncomingMessage, response: ServerResponse, actor: OperationActor, options: PublicationGatewayOptions, statusRead: ReturnType<typeof createStatusCapacity>): Promise<void> {
 const server = createMcpServer({
  listOperations: async () => listOperations(actor),
  execute: async (name, input): Promise<OperationResult<unknown>> => {
   try {
    if (name !== 'design_get_publication_status' || !operationAllowed(name, actor, 'server')) throw new DesignError('forbidden', 'This operation is not available for this connection.');
    const value = publicationStatusInputSchema.parse(input);
    const [observed, current] = await Promise.all([
     statusRead(() => readPublicationJob(options.directories, value.operationId)),
     currentPublication(options.mainOrigin, options.controlOrigin, options.agentToken),
    ]);
    return { ok: true, data: { ...observed, rollback: 'unknown', currentPublication: current } };
   } catch (error) {
    return externalResult(error instanceof z.ZodError ? { ok: false, error: { code: 'invalid_input', message: 'Operation input does not match its schema.' } } : failure(error));
   }
  },
  guide: async () => { throw new DesignError('service_unavailable', 'Guide is unavailable'); },
  resource: async () => { throw new DesignError('service_unavailable', 'Resource is unavailable'); },
 }, { stateless: true });
 const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
 try { await server.connect(transport); await transport.handleRequest(requestMessage, response, requestBody); }
 finally { await server.close(); await transport.close(); }
}

function forward(requestMessage: IncomingMessage, response: ServerResponse, options: PublicationGatewayOptions, bytes: Buffer): Promise<void> {
 return new Promise(resolve => {
  const upstream = request(new URL(requestMessage.url ?? '/mcp', options.mainOrigin), { method: requestMessage.method, headers: requestMessage.headers }, incoming => {
   response.writeHead(incoming.statusCode ?? 503, incoming.headers);
   pipeline(incoming, response, () => resolve());
  });
  upstream.once('error', () => { unavailable(response, new DesignError('service_unavailable', 'Design is unavailable')); resolve(); });
  response.once('close', () => upstream.destroy());
  upstream.end(bytes);
 });
}

export function createPublicationGateway(options: PublicationGatewayOptions) {
 const acquire = createForwardCapacity();
 const statusRead = createStatusCapacity();
 const server = createServer((requestMessage, response) => {
  void (async () => {
   let release: (() => void) | undefined, protectedWork = false;
   try {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cache-Control', 'no-store');
    assertOrigin(requestMessage, options.controlOrigin);
    const target = requestMessage.url ?? '';
    if (!target.startsWith('/') || target.startsWith('//') || target.includes('\\')) throw new DesignError('invalid_input', 'Invalid request target.');
    const url = new URL(target, options.controlOrigin);
    if (url.origin !== options.controlOrigin) throw new DesignError('invalid_input', 'Invalid request target.');
    const actor = authenticateMcp(requestMessage, url, { token: '', agentToken: options.agentToken, publisherToken: options.publisherToken });
    if (requestMessage.method !== 'POST') { response.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' }); response.end(); return; }
    if (requestMessage.headers['content-type']?.split(';')[0] !== 'application/json') throw new DesignError('invalid_input', 'Send operation inputs as application/json.');
    const bodyDeadline = setTimeout(() => requestMessage.destroy(), 60000);
    requestMessage.once('end', () => clearTimeout(bodyDeadline));
    requestMessage.once('close', () => clearTimeout(bodyDeadline));
    const length = Number(requestMessage.headers['content-length'] ?? 0);
    if (length > limit) throw new DesignError('invalid_input', 'Operation input exceeds the 10 MiB limit.');
    if (length > small) release = await acquire(response);
    let size = 0; const chunks: Buffer[] = [];
    for await (const chunk of requestMessage) {
     const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
     size += bytes.length;
     if (size > limit) throw new DesignError('invalid_input', 'Operation input exceeds the 10 MiB limit.');
     if (size > small && !release) release = await acquire(response);
     chunks.push(bytes);
    }
    const bytes = Buffer.concat(chunks);
    let body: unknown;
    try { body = JSON.parse(bytes.toString('utf8')) as unknown; }
    catch { throw new DesignError('invalid_input', 'Operation input is not valid JSON.'); }
    const route = routeSchema.safeParse(body);
    // Modern clients can probe discovery before falling back to initialize.
    // Let the same pinned SDK reject unsupported versions without needing main;
    // this does not implement discovery or intercept supported-version requests.
    // Larger bodies retain main's parsing budget and the existing forward limits.
    const protocolVersion = requestMessage.headers['mcp-protocol-version'];
    const rejectDiscovery = size <= small && route.success && route.data.method === 'server/discover'
     && typeof protocolVersion === 'string' && !SUPPORTED_PROTOCOL_VERSIONS.includes(protocolVersion);
    const isLocal = !Array.isArray(body) && route.success && (rejectDiscovery || localMethods.has(route.data.method) || route.data.method === 'tools/call' && route.data.params?.name === 'design_get_publication_status');
    if (isLocal) {
     release?.(); release = undefined;
     protect(requestMessage.socket, true);
     protectedWork = true;
     await local(body, requestMessage, response, actor, options, statusRead);
    } else {
     release ??= await acquire(response);
     protect(requestMessage.socket, true);
     protectedWork = true;
     await forward(requestMessage, response, options, bytes);
    }
   } catch (error) { unavailable(response, error); }
   finally { if (protectedWork) protect(requestMessage.socket, false); release?.(); }
  })();
 });
 // New status calls can displace incomplete or waiting ingress, while the two
 // active forwards and local status work retain their sockets.
 const protect = installIngressGuard(server);
 return server;
}
