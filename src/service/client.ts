import { requestLoopback } from './loopback-http.js';
import { isLoopbackHostname } from './security.js';
import { z } from 'zod';
import { DesignError, type OperationResult } from '../contracts/common.js';
import type { OperationDescription, OperationInput, OperationName, OperationOutput } from '../contracts/operations.js';
import { stdioBridgeHeader } from './mcp-auth.js';

const envelope = z.discriminatedUnion('ok', [z.strictObject({ ok: z.literal(true), data: z.unknown() }), z.strictObject({ ok: z.literal(false), error: z.strictObject({ code: z.string(), message: z.string(), details: z.unknown().optional() }) })]);
export function localOrigin(input: string): string {
  let url: URL;
  try { url = new URL(input); } catch { throw new DesignError('invalid_input', 'DESIGN_CONTROL_ORIGIN must identify the running local service.'); }
  if (url.protocol !== 'http:' || !isLoopbackHostname(url.hostname) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new DesignError('forbidden', 'Only an exact loopback HTTP origin is supported. The stdio bridge uses local HTTP only.');
  return url.origin;
}

export function serverOrigin(input: string): string {
  let url: URL;
  try { url = new URL(input); } catch { throw new DesignError('invalid_input', 'Server origin must be an exact HTTPS origin.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new DesignError('forbidden', 'Server origin must be an exact HTTPS origin.');
  return url.origin;
}
export function createServiceClient(options: { origin: string; token?: string; expectedActor?: 'human' | 'agent'; remote?: boolean; stdio?: boolean }) {
  if (!options.token && (options.remote || options.expectedActor !== 'human')) throw new DesignError('unauthorized', 'A bearer token is required for this connection.');
  const origin = options.remote ? serverOrigin(options.origin) : localOrigin(options.origin);
  async function request(route: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }): Promise<Response> {
    try {
      const url = `${origin}${route}`;
      const timeout = AbortSignal.timeout(120_000);
      const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
      const outgoing = { ...init, headers: { ...init?.headers, ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}) }, signal };
      return options.remote
        ? await fetch(url, { ...outgoing, credentials: 'omit', redirect: 'error' })
        : await requestLoopback(url, outgoing);
    } catch { throw new DesignError('service_unavailable', 'Cannot reach the selected local Helpra Design service. Start it on this machine, or use an explicitly approved remote adapter.'); }
  }
  async function json(route: string, init?: Parameters<typeof request>[1]): Promise<OperationResult<unknown>> {
    const response = await request(route, init);
    const parsed = envelope.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw new DesignError('service_unavailable', 'The selected endpoint did not return a Helpra Design operation result.');
    return parsed.data;
  }
  let verified = false;
  async function verify(): Promise<void> {
    if (verified || !options.expectedActor) return;
    const result = await json('/api/identity');
    if (!result.ok) throw new DesignError(result.error.code, result.error.message);
    const identity = z.object({ actor: z.enum(['human', 'agent']) }).parse(result.data);
    if (identity.actor !== options.expectedActor) throw new DesignError('forbidden', 'The service did not authenticate the requested actor.');
    verified = true;
  }
  function execute<N extends OperationName>(name: N, input: OperationInput<N>, signal?: AbortSignal): Promise<OperationResult<OperationOutput<N>>>;
  function execute(name: string, input: unknown, signal?: AbortSignal): Promise<OperationResult<unknown>>;
  async function execute(name: string, input: unknown, signal?: AbortSignal): Promise<OperationResult<unknown>> {
    await verify();
    const wireInput = options.stdio && (name === 'design_create_comment' || name === 'design_reply_comment')
      && input && typeof input === 'object' && 'authorType' in input && input.authorType === 'agent'
      ? { ...input, authorType: undefined } : input;
    return json(`/api/operations/${encodeURIComponent(name)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(options.stdio ? { [stdioBridgeHeader]: '1' } : {}) }, body: JSON.stringify(wireInput), signal,
    });
  }
  return {
    execute,
    async listOperations(): Promise<OperationDescription[]> {
      await verify();
      const result = await json('/api/operations');
      if (!result.ok) throw new DesignError(result.error.code, result.error.message);
      return z.array(z.strictObject({ name: z.string(), inputSchema: z.record(z.string(), z.unknown()) })).parse(result.data) as OperationDescription[];
    },
    async resource(id: string): Promise<{ bytes: Uint8Array; mimeType: string }> {
      await verify();
      if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(id)) throw new DesignError('invalid_input', 'Invalid resource ID.');
      const response = await request(`/api/resources/${id}`);
      if (!response.ok) {
        const result = envelope.safeParse(await response.json().catch(() => undefined));
        if (result.success && !result.data.ok) throw new DesignError(result.data.error.code, result.data.error.message);
        throw new DesignError('service_unavailable', 'The local resource could not be read.');
      }
      return { bytes: new Uint8Array(await response.arrayBuffer()), mimeType: response.headers.get('content-type') ?? 'application/octet-stream' };
    },
  };
}
