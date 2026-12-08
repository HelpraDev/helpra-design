import { DesignError } from '../contracts/common.js';
import type { SourceWindow } from '../contracts/context-read.types.js';

export const SOURCE_PAGE_BYTES = 16 * 1024;

/** Retain only the selected bytes while the caller verifies the complete stream. */
export async function verifiedSourceWindow(size: number, offset: number, length: number, text: boolean,
 verify: (consume: (chunk: Buffer) => Promise<void>) => Promise<void>): Promise<SourceWindow> {
 if (!Number.isSafeInteger(offset) || offset < 0 || offset >= size && offset !== 0 ||
     !Number.isSafeInteger(length) || length < 1 || length > SOURCE_PAGE_BYTES + 1) {
  throw new DesignError('invalid_input', 'Source byte window is outside the file or exceeds its limit');
 }
 const bytes = Buffer.alloc(Math.min(length, size - offset));
 const end = offset + bytes.length;
 let position = 0;
 let decoder = text ? new TextDecoder('utf-8', { fatal: true }) : undefined;
 const validate = (chunk?: Buffer) => {
  try { decoder?.decode(chunk, { stream: chunk !== undefined }); }
  catch { decoder = undefined; }
 };
 await verify(async chunk => {
  validate(chunk);
  const start = Math.max(position, offset), stop = Math.min(position + chunk.length, end);
  if (stop > start) bytes.set(chunk.subarray(start - position, stop - position), start - offset);
  position += chunk.length;
 });
 validate();
 return { bytes, encoding: decoder ? 'utf8' : 'base64' };
}
