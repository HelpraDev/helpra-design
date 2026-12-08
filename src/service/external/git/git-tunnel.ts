import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Socket } from 'node:net';
import { Transform } from 'node:stream';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { IntegrationNetwork } from '../integrations/network.js';
import { destinationBlocked, networkUnavailable } from '../integrations/network.js';
import { syncError } from './git-process.js';

export async function withGitTunnel<T>(network: IntegrationNetwork, remote: URL, directory: string, signal: AbortSignal,
  use: (options: string[]) => Promise<T>, maxDownloadBytes?: number): Promise<T> {
  const sockets = new Set<Socket>();
  const port = Number(remote.port || 443);
  const server = createServer({ maxHeaderSize: 4096, requestTimeout: 5000 }, (_, response) => response.writeHead(405).end());
  let blocked = false;
  let downloaded = 0;
  let overBudget = false;
  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  };
  server.on('connection', track);
  server.on('connect', (request, client: Socket, head) => {
    if (request.url !== `${remote.hostname}:${port}` || signal.aborted || overBudget || sockets.size > 8) {
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(network.timeoutMs ?? 8000)]);
    void network.open({ kind: 'git', hostname: remote.hostname, port }, deadline).then(peer => {
      if (client.destroyed || signal.aborted || overBudget) { peer.destroy(); client.destroy(); return; }
      track(peer);
      client.once('close', () => peer.destroy());
      peer.once('close', () => client.destroy());
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) peer.write(head);
      if (maxDownloadBytes === undefined) peer.pipe(client);
      else {
        const metered = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            downloaded += chunk.length;
            if (downloaded <= maxDownloadBytes) return callback(null, chunk);
            overBudget = true;
            for (const socket of sockets) socket.destroy();
            callback(syncError('git_import_budget'));
          },
        });
        metered.on('error', () => { peer.destroy(); client.destroy(); });
        peer.pipe(metered).pipe(client);
      }
      client.pipe(peer);
    }).catch(error => {
      blocked ||= typeof error === 'object' && error !== null && 'code' in error && error.code === 'integration_destination_blocked';
      client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw networkUnavailable();
    const options = ['-c', 'http.proxy=http://127.0.0.1:' + address.port, '-c', 'http.sslVerify=true',
      '-c', 'http.followRedirects=false', '-c', 'credential.helper=', '-c', 'credential.useHttpPath=true'];
    if (network.tls?.ca) {
      const ca = path.join(directory, 'integration-ca.pem');
      await writeFile(ca, [network.tls.ca].flat().map(value => value.toString()).join('\n'), { mode: 0o600 });
      options.push('-c', 'http.sslCAInfo=' + ca);
    }
    try {
      const result = await use(options);
      if (overBudget) throw syncError('git_import_budget');
      return result;
    }
    catch (error) {
      if (overBudget) throw syncError('git_import_budget');
      if (blocked) throw destinationBlocked();
      throw error;
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
