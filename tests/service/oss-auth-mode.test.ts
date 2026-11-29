import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { createService } from '../../src/service/index.js';
import { createServiceClient } from '../../src/service/client.js';
import { requestLoopback } from '../../src/service/loopback-http.js';

test.each([
  { electronEmbed: false, loopbackAutoAuth: true, expected: 'trusted_local' },
  { electronEmbed: false, loopbackAutoAuth: true, localBindHost: '::1' as const, expected: 'trusted_local' },
  { electronEmbed: true, loopbackAutoAuth: true, expected: 'electron_embed' },
  { electronEmbed: true, loopbackAutoAuth: false, expected: 'remote_session' },
])('identity classifies the trusted listener and preserves bearer and proxy checks: $expected $localBindHost', async options => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'helpra-auth-mode-'));
  const service = await createService({ stateDir: root, ...options });
  try {
    const url = `${service.controlOrigin}/api/identity`;
    if (options.localBindHost === '::1') {
      expect(service.controlOrigin).toMatch(/^http:\/\/\[::1\]:/);
      const agent = createServiceClient({ origin: service.controlOrigin, token: service.agentToken, expectedActor: 'agent' });
      expect(await agent.execute('design_list_projects', {})).toMatchObject({ ok: true });
    }
    const anonymous = await requestLoopback(url);
    expect(anonymous.status).toBe(options.loopbackAutoAuth ? 200 : 401);
    if (options.loopbackAutoAuth) expect(await anonymous.json()).toMatchObject({ data: { actor: 'human', authMode: options.expected } });
    for (const [actor, token] of [['human', service.token], ['agent', service.agentToken]]) {
      const authenticated = await requestLoopback(url, { headers: { Authorization: `Bearer ${token}` } });
      expect(await authenticated.json()).toMatchObject({ data: { actor, authMode: options.expected } });
    }
    expect((await requestLoopback(url, { headers: { Forwarded: 'for=192.0.2.1' } })).status).toBe(401);
    const proxied = await requestLoopback(url, { headers: { Forwarded: 'for=192.0.2.1', Authorization: `Bearer ${service.token}` } });
    expect(await proxied.json()).toMatchObject({ data: { authMode: 'remote_session' } });
  } finally { await service.close(); await rm(root, { recursive: true, force: true }); }
});
