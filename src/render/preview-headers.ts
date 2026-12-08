import type { ServerResponse } from 'node:http';
export function previewHeaders(response: ServerResponse, controlOrigin: string, sandbox = false, scopedSource?: string): void {
  // Separate the preview's renderer work from the same-site editor on another port.
  response.setHeader('Origin-Agent-Cluster', '?1');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Cache-Control', 'no-store');
  const source = scopedSource ?? "'self'";
  response.setHeader('Content-Security-Policy', `default-src 'none'; script-src ${source} 'unsafe-inline'; style-src ${source} 'unsafe-inline'; img-src ${source} data: blob:; font-src ${source} data:; media-src ${source} data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; worker-src 'none'; frame-ancestors ${controlOrigin}`);
 if (scopedSource) {
  response.setHeader('Content-Security-Policy', `${String(response.getHeader('Content-Security-Policy'))}; sandbox allow-scripts`);
  response.setHeader('Access-Control-Allow-Origin', 'null');
  return;
 }
 if (sandbox) response.setHeader('Content-Security-Policy', `${String(response.getHeader('Content-Security-Policy'))}; sandbox allow-scripts allow-same-origin`);
}
