import { createServer } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';

export async function serveExport(root: string): Promise<{ origin: string; close(): Promise<void> }> {
  const realRoot = await realpath(root);
  const mime: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2' };
  const server = createServer((request, response) => {
    void (async () => {
      try {
        const pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
        const file = await realpath(resolve(realRoot, `.${pathname === '/' ? '/index.html' : pathname}`));
        if (!file.startsWith(realRoot + sep)) { response.writeHead(403).end(); return; }
        response.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream' });
        response.end(await readFile(file));
      } catch { response.writeHead(404).end(); }
    })();
  });
  await new Promise<void>((resolveReady, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolveReady); });
  const address = server.address();
  if (!address || typeof address === 'string') { server.close(); throw new Error('Owned static export server did not bind'); }
  return { origin: `http://127.0.0.1:${address.port}`, close: () => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }) };
}
