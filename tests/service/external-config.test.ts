import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateOrigins } from '../../src/contracts/origins.js';
import { DEFAULT_DESIGN_HOME, designWorkspace, externalWorkspace } from '../../src/project/design-workspace.js';
import { t3Configuration } from '../../src/service/agent/t3code-config.js';
import { parseExternalStart, resolveExternalTransport } from '../../src/service/external/config.js';
import { clientNetworkKey, secretDigest } from '../../src/service/external/sessions.js';
import { operationAllowed } from '../../src/service/operation-policy.js';
import { authenticate } from '../../src/service/security.js';
import { identitySchema } from '../../src/ui/session.schemas.js';

const publicOrigin = 'https://design.example.test';
const previewOrigin = 'https://frames.example.test';

describe('external command configuration', () => {
  it('uses the same external profile for the short and explicit start commands', () => {
    expect(parseExternalStart(['--external'])).toEqual(parseExternalStart(['start', '--external']));
    const defaults = externalWorkspace();
    expect(defaults.root).toBe(path.join(path.dirname(DEFAULT_DESIGN_HOME), 'design-external'));
    expect(defaults.state).toBe(path.join(defaults.root, 'state', 'external'));
    expect(defaults.state).not.toBe(designWorkspace(undefined, {}).state);
    expect(parseExternalStart(['--external', '--state-dir', 'runtime']).stateDir).toBe(path.resolve('runtime'));
  });

  it('normalizes HTTPS origins and suggests a different preview hostname', () => {
    expect(parseExternalStart(['--external', '--public-origin=HTTPS://DESIGN.EXAMPLE.TEST:443/']).origins).toEqual({
      controlOrigin: publicOrigin,
      previewOrigin: 'https://preview.design.example.test',
      derivedPreview: true,
    });
    expect(parseExternalStart(['start', '--external', '--public-origin', publicOrigin, '--preview-origin', previewOrigin]).origins)
      .toEqual({ controlOrigin: publicOrigin, previewOrigin, derivedPreview: false });
  });

  it.each([
    ['--mode', 'local'], ['--mode=remote'], ['--mode', 'publication'], ['--server'], ['--control-origin', publicOrigin],
    ['--allow-private-http-origins'], ['--port', '0'], ['--state-dir'], ['--state-dir', ''], ['--external'],
    ['--public-origin', publicOrigin, '--public-origin', previewOrigin], ['--preview-origin', previewOrigin],
    ['demo'], ['mcp'], ['orca-bridge'], ['start', 'extra'],
  ])('rejects incompatible arguments %j', (...args) => {
    expect(() => parseExternalStart(['--external', ...args])).toThrow(expect.objectContaining({ code: 'invalid_input' }));
  });

  it.each([
    'http://design.example.test', 'https://user:password@design.example.test', 'https://@design.example.test',
    'https://design.example.test/path', 'https://design.example.test/a/..', 'https://design.example.test?',
    'https://design.example.test#', ' https://design.example.test', 'https://design.example.test\\',
    'https://127.0.0.1', 'https://[::1]', 'https://0x7f000001', 'https://localhost', 'https://test.localhost',
    'https://design.example.test:0',
  ])('rejects a non-public origin %s', origin => {
    expect(() => parseExternalStart(['--external', '--public-origin', origin])).toThrow(expect.objectContaining({ code: 'invalid_input' }));
  });

  it('requires different hosts even when the ports differ', () => {
    expect(() => parseExternalStart(['--external', '--public-origin', publicOrigin, '--preview-origin', `${publicOrigin}:8443`]))
      .toThrow(expect.objectContaining({ code: 'invalid_input' }));
    expect(() => validateOrigins({ controlOrigin: 'http://127.0.0.1:4310', previewOrigin: 'http://127.0.0.1:4311' }, 'local')).not.toThrow();
    expect(() => validateOrigins({ controlOrigin: 'http://192.168.1.2:4310', previewOrigin: 'http://192.168.1.3:4311' }, 'remote', true)).not.toThrow();
    expect(() => validateOrigins({ controlOrigin: publicOrigin, previewOrigin: `${publicOrigin}:8443` }, 'server')).not.toThrow();
  });

  it('keeps external out of legacy authentication, operations and host IDE configuration', () => {
    expect(t3Configuration('external', 'unused', { DESIGN_T3_ENABLED: '1' })).toBeUndefined();
    expect(operationAllowed('design_list_projects', { kind: 'human', trustedLocal: true }, 'external')).toBe(false);
    const request = new IncomingMessage(new Socket());
    request.headers.authorization = 'Bearer fixture-local-token';
    expect(() => authenticate(request, 'fixture-local-token', 'fixture-agent-token', 'external'))
      .toThrow(expect.objectContaining({ code: 'unauthorized' }));
    expect(identitySchema.safeParse({ actor: 'human', mode: 'external', previewOrigin, operations: [] }).success).toBe(false);
  });
});

describe('external login network address', () => {
  function connection(peer: string, ...addresses: string[]): IncomingMessage {
    const socket = new Socket();
    Object.defineProperty(socket, 'remoteAddress', { value: peer });
    const request = new IncomingMessage(socket);
    if (addresses.length) request.headersDistinct = { 'x-real-ip': addresses };
    return request;
  }

  it('trusts X-Real-IP only when enabled on a loopback proxy connection', async () => {
    const options = parseExternalStart(['--external', '--public-origin', publicOrigin, '--tls-mode', 'proxy', '--proxy-client-ip', 'x-real-ip']);
    if (!options.origins) throw new Error('Expected fixture origins.');
    const proxy = await resolveExternalTransport(options.origins, null, options.transport);
    const client = '192.0.2.20';
    expect(clientNetworkKey(connection('127.0.0.1', client), proxy)).toBe(secretDigest(client));
    expect(clientNetworkKey(connection('::ffff:127.0.0.1', '::ffff:192.0.2.20'), proxy)).toBe(secretDigest(client));
    expect(clientNetworkKey(connection('::1', '2001:db8::1234'), proxy)).toBe(secretDigest('2001:db8:0:0/64'));
    expect(clientNetworkKey(connection('192.0.2.21', client), proxy)).toBeUndefined();
    expect(clientNetworkKey(connection('127.0.0.1', client), { mode: 'proxy', controlPort: 4310, previewPort: 4311, trustProxyClientIp: false }))
      .toBeUndefined();
    expect(clientNetworkKey(connection('192.0.2.21', client), { mode: 'acme', email: 'fixture@example.test' }))
      .toBe(secretDigest('192.0.2.21'));
  });

  it('falls back to the account limit when no single usable client address is supplied', () => {
    const proxy = { mode: 'proxy' as const, controlPort: 4310, previewPort: 4311, trustProxyClientIp: true };
    for (const addresses of [
      [], ['192.0.2.20', '192.0.2.20'], ['192.0.2.20, 192.0.2.21'], ['192.0.2.20:443'], ['fe80::1%eth0'],
      ['not-an-ip'], ['127.0.0.1'], ['::ffff:7f00:1'], ['::'], ['0.0.0.0'],
    ]) expect(clientNetworkKey(connection('127.0.0.1', ...addresses), proxy)).toBeUndefined();
  });
});
