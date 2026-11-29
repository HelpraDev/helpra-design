import { DesignError } from '../contracts/common.js';
import type { ContextResult, OperationInput } from '../contracts/operations.js';
import type { NativeSourceRef } from '../contracts/context-read.types.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import type { RendererService } from '../contracts/render.js';
import { sourceMimeType } from '../contracts/source-mime.js';
import { contextScope, sourceCursor } from './context-cursor.js';
import { mcpTextBytes } from './mcp-content.js';

export async function sourceReference(reader: SnapshotReader, renderer: RendererService, workingCopyId: string, path: string, role: NativeSourceRef['role']): Promise<NativeSourceRef> {
 const file = reader.members.get(path);
 if (!file) throw new DesignError('missing_reference', 'Source path is not a member of this saved revision');
 const bytes = await reader.readBytes(path), mimeType = sourceMimeType(path);
 const resource = await renderer.sourceResource({ workingCopyId, contentRevision: reader.record.contentRevision, path, bytes, mimeType });
 return { ...file, mimeType, role, resource, uri: `helpra-design://resources/${resource.id}` };
}

export function fitsContext(data: ContextResult, budget: number): boolean {
 // Publication status may change between the operation and its final decoration.
 return mcpTextBytes(data) <= budget - 256;
}

function textEncoding(bytes: Uint8Array, mimeType: string): 'utf8' | 'base64' {
 if (!/^(?:text\/|application\/json|image\/svg\+xml)/.test(mimeType)) return 'base64';
 try { new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); return 'utf8'; } catch { return 'base64'; }
}

/** Offsets address original bytes; UTF-8 boundaries and BOMs survive exact reconstruction. */
export function sourceChunk(base: ContextResult, input: OperationInput<'design_get_context'>, reference: NativeSourceRef, bytes: Uint8Array, start: number): ContextResult {
 if (start > bytes.length || start === bytes.length && start !== 0) throw new DesignError('invalid_input', 'Source cursor offset is outside this file');
 const encoding = textEncoding(bytes, reference.mimeType), full = input.read === 'full';
 if (encoding === 'utf8' && start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) throw new DesignError('invalid_input', 'Source cursor is inside a UTF-8 code point');
 const make = (end: number): ContextResult => ({ ...base, sources: [reference], chunk: {
  path: reference.path, hash: reference.hash, size: bytes.length, mimeType: reference.mimeType, encoding,
  offset: start, nextOffset: end, complete: end === bytes.length,
  content: encoding === 'utf8' ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(start, end)) : Buffer.from(bytes.subarray(start, end)).toString('base64'),
 }, ...(end < bytes.length ? { nextCursor: sourceCursor(contextScope(input), end) } : {}) });
 if (full) {
  if (input.cursor) throw new DesignError('invalid_input', 'Full source reads do not accept a chunk cursor');
  return make(bytes.length);
 }
 const boundary = (end: number): number => {
  if (encoding === 'utf8') while (end > start && end < bytes.length && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return end;
 };
 if (bytes.length - start <= 16 * 1024 && fitsContext(make(bytes.length), 16 * 1024)) return make(bytes.length);
 let low = start, high = Math.min(bytes.length, start + 16 * 1024), best = start;
 while (low <= high) {
  const middle = Math.floor((low + high) / 2), end = boundary(middle);
  if (fitsContext(make(end), 16 * 1024)) { best = end; low = middle + 1; } else high = middle - 1;
 }
 if (best === start && bytes.length > start) throw new DesignError('resource_limit', 'Source metadata exceeds the compact budget; use an explicit full read');
 const result = make(best);
 if (!fitsContext(result, 16 * 1024)) throw new DesignError('resource_limit', 'Source metadata exceeds the compact budget');
 return result;
}
