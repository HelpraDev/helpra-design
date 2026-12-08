import { DesignError } from '../contracts/common.js';
import type { ContextResult } from '../contracts/operations.js';
import type { NativeSourceRef, SourceChunk, SourceWindow } from '../contracts/context-read.types.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import type { RendererService } from '../contracts/render.js';
import { sourceMimeType } from '../contracts/source-mime.js';
import { sourceCursor, type SourceCursor } from './context-cursor.js';
import { mcpTextBytes } from './mcp-content.js';
import { SOURCE_PAGE_BYTES } from '../project/source-window.js';

export async function sourceReference(reader: SnapshotReader, renderer: RendererService, workingCopyId: string, path: string,
 role: NativeSourceRef['role'], verifiedBytes?: Uint8Array): Promise<NativeSourceRef> {
 const file = reader.members.get(path);
 if (!file) throw new DesignError('missing_reference', 'Source path is not a member of this saved revision');
 const bytes = verifiedBytes ?? await reader.readBytes(path), mimeType = sourceMimeType(path);
 const resource = await renderer.sourceResource({ workingCopyId, contentRevision: reader.record.contentRevision, path, bytes, mimeType });
 return { ...file, mimeType, role, resource, uri: `helpra-design://resources/${resource.id}` };
}

export function fitsContext(data: ContextResult, budget: number): boolean {
 // Publication status may change between the operation and its final decoration.
 return mcpTextBytes(data) <= budget - 256;
}

const isTextSource = (mimeType: string): boolean => /^(?:text\/|application\/json|image\/svg\+xml)/.test(mimeType);

function textEncoding(bytes: Uint8Array, mimeType: string): 'utf8' | 'base64' {
 if (!isTextSource(mimeType)) return 'base64';
 try { new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); return 'utf8'; } catch { return 'base64'; }
}

type ChunkMember = Pick<SourceChunk, 'path' | 'hash' | 'size' | 'mimeType'>;

function makeChunk(member: ChunkMember, window: SourceWindow, start: number, end: number): SourceChunk {
 const bytes = window.bytes.subarray(0, end);
 return { ...member, encoding: window.encoding, offset: start, nextOffset: start + end, complete: start + end === member.size,
  content: window.encoding === 'utf8' ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) : Buffer.from(bytes).toString('base64') };
}

export async function readSourcePage<T>(reader: SnapshotReader, path: string, start: number,
 make: (chunk: SourceChunk) => T): Promise<T> {
 const file = reader.members.get(path);
 if (!file) throw new DesignError('missing_reference', 'Source path is not a member of this saved revision');
 if (!reader.readWindow) throw new DesignError('snapshot_unavailable', 'A verified source byte window is unavailable');
 const mimeType = sourceMimeType(path);
 const window = await reader.readWindow(path, start, SOURCE_PAGE_BYTES + 1, isTextSource(mimeType));
 return boundSourcePage({ ...file, mimeType }, window, start, make);
}

/** Offsets address original bytes; the extra byte lets the page stop before a split code point. */
function boundSourcePage<T>(member: ChunkMember, window: SourceWindow, start: number, build: (chunk: SourceChunk) => T): T {
 const { bytes, encoding } = window;
 const continuation = (index: number) => encoding === 'utf8' && ((bytes[index] ?? 0) & 0xc0) === 0x80;
 if (continuation(0)) throw new DesignError('invalid_input', 'Source cursor is inside a UTF-8 code point');
 const make = (end: number) => build(makeChunk(member, window, start, end));
 const fits = (page: T) => mcpTextBytes(page) <= SOURCE_PAGE_BYTES - 256;
 const maximum = Math.min(bytes.length, SOURCE_PAGE_BYTES);
 const boundary = (end: number): number => {
  while (end > 0 && continuation(end)) end--;
  return end;
 };
 if (maximum === bytes.length && fits(make(maximum))) return make(maximum);
 let low = 0, high = maximum, best = 0;
 while (low <= high) {
  const middle = Math.floor((low + high) / 2), end = boundary(middle);
  if (fits(make(end))) { best = end; low = middle + 1; } else high = middle - 1;
 }
 if (best === 0 && bytes.length) throw new DesignError('resource_limit', 'Source metadata exceeds the compact budget; use an explicit full read');
 const result = make(best);
 if (!fits(result)) throw new DesignError('resource_limit', 'Source metadata exceeds the compact budget');
 return result;
}

export function fullSourceChunk(base: ContextResult, reference: NativeSourceRef, bytes: Uint8Array): ContextResult {
 const { path, hash, size, mimeType } = reference;
 return { ...base, sources: [reference], chunk: makeChunk({ path, hash, size, mimeType },
  { bytes, encoding: textEncoding(bytes, mimeType) }, 0, bytes.length) };
}

export function sourcePageContext(base: ContextResult, scope: Omit<SourceCursor, 'offset'>, reader: SnapshotReader, path: string, start: number): Promise<ContextResult> {
 return readSourcePage(reader, path, start, chunk => ({ ...base, sources: [], chunk,
  ...(chunk.complete ? {} : { nextCursor: sourceCursor(scope, chunk.nextOffset) }) }));
}
