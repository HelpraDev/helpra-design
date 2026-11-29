import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { OperationResult } from '../contracts/common.js';
import { sourceReferenceSchema } from '../contracts/context-read.schemas.js';

const sourcesSchema = z.object({ sources: z.array(sourceReferenceSchema) });
/** Shared serialization keeps bounded source pages honest about JSON escaping and links. */
export function sourceLinks(data: unknown): CallToolResult['content'] {
 const parsed = sourcesSchema.safeParse(data);
 return parsed.success ? parsed.data.sources.map(source => ({ type: 'resource_link', uri: source.uri, name: source.path, mimeType: source.mimeType })) : [];
}
export function mcpTextEnvelope(result: OperationResult<unknown>): CallToolResult {
 return { content: [{ type: 'text', text: JSON.stringify(result) }, ...(result.ok ? sourceLinks(result.data) : [])], isError: !result.ok };
}
export function mcpTextBytes(data: unknown): number {
 return Buffer.byteLength(JSON.stringify(mcpTextEnvelope({ ok: true, data })), 'utf8');
}

// Bound the extra copy independently of tools whose text response has no budget.
const structuredLimit = 16 * 1024;
function record(value: unknown): value is Record<string, unknown> {
 return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function containsEncodedBytes(value: unknown): boolean {
 const pending: unknown[] = [value];
 while (pending.length) {
  const item = pending.pop();
  if (typeof item === 'string' && /^data:[^,]*;base64,/i.test(item)) return true;
  if (Array.isArray(item)) pending.push(...item);
  else if (record(item)) {
   if (item.encoding === 'base64' || typeof item.blob === 'string' || typeof item.base64 === 'string') return true;
   pending.push(...Object.values(item));
  }
 }
 return false;
}
/** Reuse exactly the JSON visible in the text block; never expose unrendered data. */
export function mcpStructuredSuccess(result: OperationResult<unknown>, response: CallToolResult, maximum?: number): Record<string, unknown> | undefined {
 if (!result.ok || !record(result.data)) return undefined;
 const first = response.content[0];
 if (!first || first.type !== 'text' || first.text.length > structuredLimit) return undefined;
 if (Buffer.byteLength(first.text, 'utf8') > structuredLimit) return undefined;
 const parsed: unknown = JSON.parse(first.text);
 if (!record(parsed) || containsEncodedBytes(parsed)) return undefined;
 if (maximum && Buffer.byteLength(JSON.stringify({ ...response, structuredContent: parsed }), 'utf8') > maximum) return undefined;
 return parsed;
}
