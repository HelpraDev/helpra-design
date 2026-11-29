import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { PublicationPublisher } from '../../src/publication/publish.js';
import { publicationStatusFixture } from './publication-status-harness.js';

// The publication host uses POSIX ownership and filesystem primitives.
test.runIf(process.platform !== 'win32')('trickled relay response reaches an absolute deadline and releases the next request', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'relay-deadline-'));
 const controlOrigin = 'https://control.example.invalid', token = 'p'.repeat(43);
 const fixture = await publicationStatusFixture(root, () => 'http://127.0.0.1:1', controlOrigin, 'r'.repeat(43), token);
 let count = 0, disconnected = false;
 const upstream = createServer((_request, response) => {
  count++;
  response.writeHead(200, { 'Content-Type': 'application/json' });
  if (count === 1) {
   const timer = setInterval(() => response.write(' '), 400);
   response.once('close', () => { disconnected = true; clearInterval(timer); });
  } else {
   response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code: 'publication_not_found', message: 'missing' } }) }] } }));
  }
 });
 await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
 const address = upstream.address();
 if (!address || typeof address === 'string') throw new Error('fixture did not bind');
 try {
  const publisher = new PublicationPublisher({ ...fixture.publish, gateway: { origin: `http://127.0.0.1:${address.port}`, controlOrigin, publisherToken: token } });
  await publisher.initialize();
  const input = { operationId: 'first', repository: 'example-org/design-assets' as const, branch: 'dev' as const, sourceCommit: 'a'.repeat(40), expected: { sourceCommit: 'b'.repeat(40), storeTreeDigest: `sha256:${'c'.repeat(64)}` } };
  const started = performance.now();
  const first = publisher.request(input).catch(error => error);
  const second = publisher.request({ ...input, operationId: 'second' });
  expect(await first).toMatchObject({ code: 'service_unavailable' });
  expect(performance.now() - started).toBeLessThan(4500);
  expect((await second).state).toBe('queued');
  expect(disconnected).toBe(true);
 } finally {
  upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()));
  await fixture.close(); await rm(root, { recursive: true, force: true });
 }
}, 10000);
