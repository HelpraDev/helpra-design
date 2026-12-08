import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IntegrationNetwork } from '../../src/service/external/integrations/network.js';
import { makeTestAuthority } from './external-network.js';

export async function integrationFixtureNetwork(hosts: string[], timeoutMs = 3000) {
  const directory = await mkdtemp(path.join(tmpdir(), 'helpra-integrations-'));
  const authority = await makeTestAuthority(directory);
  const certificate = await authority.issue(hosts);
  const tls = { cert: await readFile(certificate.cert), key: await readFile(certificate.key) };
  const endpoints = new Map<string, number>();
  const network: IntegrationNetwork = {
    timeoutMs, tls: { ca: authority.ca },
    async open({ hostname, port, kind }, signal) {
      const local = endpoints.get(`${kind}:${hostname}:${port}`);
      if (!local) throw new Error('Missing local integration fixture endpoint');
      const socket = connect({ host: '127.0.0.1', port: local, signal });
      await once(socket, 'connect');
      return socket;
    },
  };
  return {
    tls, network,
    map(kind: 'git' | 'smtp', host: string, port: number, local = port) { endpoints.set(`${kind}:${host}:${port}`, local); },
    close: () => rm(directory, { recursive: true, force: true }),
  };
}
