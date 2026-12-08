import type { IncomingMessage } from 'node:http';
import { DesignError } from '../../contracts/design-error.js';

export function header(request: IncomingMessage, name: string): string | undefined {
  const values = request.headersDistinct[name];
  if (values && values.length !== 1) throw new DesignError('forbidden', 'Duplicate request header.');
  return values?.[0];
}

export function assertExternalHost(request: IncomingMessage, expected: string): void {
  if (header(request, 'host') !== expected) throw new DesignError('forbidden', 'Unexpected Host header.');
}

export function requestTarget(request: IncomingMessage): { target: string; pathname: string } {
  const target = request.url ?? '';
  if (!/^\/(?!\/)/.test(target) || /[\\#\s\p{Cc}]/u.test(target)) {
    throw new DesignError('invalid_input', 'An origin-form request target is required.');
  }
  return { target, pathname: target.split('?', 1)[0] ?? '' };
}

export function assertAuthRequest(request: IncomingMessage, origin: string, mutation: boolean): void {
  if (header(request, 'authorization') !== undefined) throw new DesignError('unauthorized', 'A browser session is required.');
  const actual = header(request, 'origin');
  const site = header(request, 'sec-fetch-site');
  if ((mutation || actual !== undefined) && actual !== origin || site !== undefined && site !== 'same-origin' && site !== 'none') {
    throw new DesignError('forbidden', 'Unexpected request origin.');
  }
}

export async function readAuthJson(request: IncomingMessage, limit = 8192): Promise<unknown> {
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(header(request, 'content-type') ?? '') ||
      header(request, 'content-encoding') !== undefined) {
    throw new DesignError('invalid_input', 'Send authentication inputs as application/json.');
  }
  const text = await readRequestText(request, limit);
  try { return JSON.parse(text) as unknown; }
  catch { throw new DesignError('invalid_input', 'Authentication input is not valid JSON.'); }
}

export async function readRequestText(request: IncomingMessage, limit: number): Promise<string> {
  const size = Number(header(request, 'content-length') ?? 0);
  if (size > limit) throw new DesignError('invalid_input', 'Authentication input exceeds its byte limit.');
  const chunks: Buffer[] = [];
  let actualSize = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    actualSize += buffer.length;
    if (actualSize > limit) throw new DesignError('invalid_input', 'Authentication input exceeds its byte limit.');
    chunks.push(buffer);
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)); }
  catch { throw new DesignError('invalid_input', 'Authentication input is not valid UTF-8.'); }
}
