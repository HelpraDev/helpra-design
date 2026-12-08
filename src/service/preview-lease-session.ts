import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { previewSessionHeader } from '../contracts/preview-lease.js';
import { DesignError } from '../contracts/common.js';
import { equal } from './security.js';

const requestHeader = previewSessionHeader.toLowerCase();

export function localPreviewSessions() {
 const signingKey = randomBytes(32);
 const signature = (id: string) => createHmac('sha256', signingKey).update(id).digest('base64url');
 const credential = (request: IncomingMessage) => {
  const value = request.headers[requestHeader];
  if (typeof value !== 'string') return;
  const match = /^([A-Za-z0-9_-]{24})\.([A-Za-z0-9_-]{43})$/.exec(value);
  if (match?.[1] && match[2] && equal(match[2], signature(match[1]))) return match[1];
 };
 return {
  identify(request: IncomingMessage, response: ServerResponse): void {
   if (request.headers['sec-fetch-site'] !== 'same-origin') return;
   const id = credential(request) ?? randomBytes(18).toString('base64url');
   // Loopback preview and control can share a hostname. Keep the proof in
   // control JS memory so the browser cannot attach it to preview requests.
   response.setHeader(previewSessionHeader, id + '.' + signature(id));
  },
  require(request: IncomingMessage): string {
   const id = credential(request);
   if (!id || request.headers['sec-fetch-site'] !== 'same-origin') throw new DesignError('unauthorized', 'An active local browser session is required');
   return 'local:' + id;
  },
 };
}

export function previewCredential(secret: string): string {
 return createHash('sha256').update(secret).digest('hex');
}
