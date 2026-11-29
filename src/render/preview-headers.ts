import type { ServerResponse } from 'node:http';
export function previewHeaders(response: ServerResponse, controlOrigin: string, sandbox = false): void {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; worker-src 'none'; frame-ancestors ${controlOrigin}`);
 if (sandbox) response.setHeader('Content-Security-Policy', `${String(response.getHeader('Content-Security-Policy'))}; sandbox allow-scripts allow-same-origin`);
}
