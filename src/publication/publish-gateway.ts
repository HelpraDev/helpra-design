import { request } from 'node:http';
import { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import { publicationStatusResultSchema } from '../contracts/publication-status.schemas.js';
import type { PublicationStatusResult } from '../contracts/publication-status.types.js';

export interface PublicationGatewayAccess { origin: string; controlOrigin: string; publisherToken: string }
const envelope = z.discriminatedUnion('ok', [
 z.strictObject({ ok: z.literal(true), data: publicationStatusResultSchema }),
 z.strictObject({ ok: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) }),
]);
const reply = z.object({ jsonrpc: z.literal('2.0'), id: z.literal(1), result: z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })), isError: z.boolean().optional() }) });

/** Fixed internal MCP call; a failed request is never replayed as a write. */
export async function readGatewayPublicationStatus(access: PublicationGatewayAccess, operationId: string): Promise<PublicationStatusResult | undefined> {
 const origin = new URL(access.origin), control = new URL(access.controlOrigin);
 if (origin.protocol !== 'http:' || !['helpra-design-status', '127.0.0.1'].includes(origin.hostname) || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) throw new DesignError('service_unavailable', 'Publication status is unavailable');
 const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'design_get_publication_status', arguments: { operationId } } });
 try {
  const response = await new Promise<string>((resolve, reject) => {
   const controller = new AbortController();
   const deadline = setTimeout(() => controller.abort(), 3500);
   const outgoing = request(new URL('/mcp', origin), { method: 'POST', headers: {
    Host: control.host, Authorization: `Bearer ${access.publisherToken}`, 'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25',
   }, signal: controller.signal }, incoming => {
    const chunks: Buffer[] = []; let size = 0;
    incoming.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 65536) incoming.destroy(); else chunks.push(chunk); });
    incoming.once('error', error => { clearTimeout(deadline); reject(error); });
    incoming.once('end', () => {
     clearTimeout(deadline);
     if (incoming.statusCode === 200) resolve(Buffer.concat(chunks).toString('utf8'));
     else reject(new Error('unavailable'));
    });
   });
   outgoing.once('error', error => { clearTimeout(deadline); reject(error); }); outgoing.end(payload);
  });
  const value = reply.parse(JSON.parse(response) as unknown), text = value.result.content.find(item => item.type === 'text')?.text;
  if (!text) throw new Error('unavailable');
  const result = envelope.parse(JSON.parse(text) as unknown);
  if (!result.ok) {
   if (result.error.code === 'publication_not_found') return undefined;
   throw new Error('unavailable');
  }
  if (value.result.isError) throw new Error('unavailable');
  return result.data;
 } catch { throw new DesignError('service_unavailable', 'Publication status is unavailable'); }
}
