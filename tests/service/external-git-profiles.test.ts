import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { externalIntegrationApi, gitProfileSchema, gitProfilesSchema, gitRepositoryPageSchema } from '../../src/contracts/external-integrations.js';
import { operatorNetwork } from '../../src/service/external/integrations/network.js';
import { errorCode, matchVersion, result } from '../fixtures/external-account.js';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { alternateToken, gitOrigins, gitProviderFixture, gitTokens } from '../fixtures/external-git-provider.js';

const route = externalIntegrationApi.profiles;
let fixture: ExternalEditorFixture;
let provider: Awaited<ReturnType<typeof gitProviderFixture>>;

beforeAll(async () => {
  provider = await gitProviderFixture(500);
  fixture = await externalEditorFixture({ integrationNetwork: provider.network });
});

afterAll(async () => { await fixture?.close(); await provider?.close(); });

describe('external Git profiles', () => {
  it('verifies GitHub and GitLab accounts, pages repositories and masks credentials', async () => {
    const owner = await fixture.session('admin');
    for (const kind of ['github', 'gitlab'] as const) {
      const input = { label: kind, provider: kind, baseOrigin: gitOrigins[kind] + '/', secret: gitTokens[kind] };
      const created = await fixture.raw(route, owner.headers, 'POST', input);
      const profile = result(created, gitProfileSchema);
      expect(created.status).toBe(201);
      expect(created.body).not.toContain(input.secret);
      expect(profile).toMatchObject({ provider: kind, hasSecret: true, verification: 'verified', baseOrigin: gitOrigins[kind], version: 1 });
      const repos = route + '/' + profile.id + '/repositories?page=';
      expect(result(await fixture.raw(repos + '1', owner.headers), gitRepositoryPageSchema)).toMatchObject({
        items: [{ id: '10', path: 'alpha/portal-design', permission: 'write' }, { id: '30', permission: 'read' }], nextPage: 2,
      });
      expect(result(await fixture.raw(repos + '2', owner.headers), gitRepositoryPageSchema)).toMatchObject({
        items: [{ id: '20', path: 'alpha/second-design' }], nextPage: null,
      });
      expect((await fixture.raw(repos + '1&page=2', owner.headers)).status).toBe(400);
    }
    const listed = await fixture.raw(route, owner.headers);
    expect(result(listed, gitProfilesSchema).map(item => item.provider)).toEqual(['github', 'gitlab']);
    expect(listed.body).not.toContain(gitTokens.github);
    expect(listed.body).not.toContain(gitTokens.gitlab);
    expect((await fixture.raw(route, (await fixture.session('designer')).headers)).status).toBe(403);
    expect((await fixture.raw(route, owner.headers, 'GET', undefined, true)).status).toBeGreaterThanOrEqual(400);
    expect((await fixture.raw(route, { ...owner.headers, 'X-CSRF-Token': undefined }, 'POST', {})).status).toBe(403);
  });

  it('reports credential, permission, rate limit, timeout and unsafe redirect before saving', async () => {
    const owner = await fixture.session('admin');
    const input = { label: 'Denied profile', provider: 'gitlab', baseOrigin: gitOrigins.gitlab, secret: gitTokens.gitlab };
    try {
      for (const [mode, status, code] of [
        [401, 400, 'git_credentials'], [403, 403, 'git_permission'], [429, 429, 'git_rate_limited'],
        ['timeout', 503, 'integration_network_unavailable'], ['redirect', 503, 'integration_network_unavailable'],
      ] as const) {
        provider.error(mode);
        const response = await fixture.raw(route, owner.headers, 'POST', input);
        expect(response.status).toBe(status);
        expect(errorCode(response)).toBe(code);
        expect(response.body).not.toContain(input.secret);
      }
    } finally { provider.error(undefined); }
    const listed = result(await fixture.raw(route, owner.headers), gitProfilesSchema);
    expect(listed.some(profile => profile.label === input.label)).toBe(false);
  });

  it('rechecks saved secrets, records the last verification outcome and uses optimistic updates', async () => {
    const owner = await fixture.session('admin');
    const input = { label: 'Editable GitHub', provider: 'github', baseOrigin: gitOrigins.github, secret: gitTokens.github };
    const profile = result(await fixture.raw(route, owner.headers, 'POST', input), gitProfileSchema);
    const path = route + '/' + profile.id;
    const signed = (version: number) => ({ ...owner.headers, ...matchVersion(version) });
    provider.error(403);
    let failed;
    try {
      failed = result(await fixture.raw(path + '/verify', signed(profile.version), 'POST', {}), gitProfileSchema);
      expect(failed).toMatchObject({ verification: 'permission', hasSecret: true, version: profile.version + 1 });
      expect(errorCode(await fixture.raw(path + '/repositories', owner.headers))).toBe('git_unverified');
    } finally { provider.error(undefined); }
    const verified = result(await fixture.raw(path + '/verify', signed(failed.version), 'POST', {}), gitProfileSchema);
    expect(verified.verification).toBe('verified');
    const update = { ...input, label: 'Updated GitHub', secret: alternateToken };
    expect((await fixture.raw(path, signed(failed.version), 'PATCH', update)).status).toBe(409);
    const updated = result(await fixture.raw(path, signed(verified.version), 'PATCH', update), gitProfileSchema);
    expect(updated).toMatchObject({ label: update.label, hasSecret: true });
    const renamed = result(await fixture.raw(path, signed(updated.version), 'PATCH', { ...update, label: 'Renamed again', secret: undefined }), gitProfileSchema);
    expect(renamed.label).toBe('Renamed again');
    expect((await fixture.raw(path, signed(renamed.version), 'DELETE', {})).status).toBe(200);
    expect(await fixture.store.integration({ action: 'gitCredential', id: profile.id, version: renamed.version })).toBeNull();
  });
});

it('rejects unlisted origins and all resolved loopback, link-local and mapped addresses before connecting', async () => {
  const target = { kind: 'git' as const, hostname: 'git.example.test', port: 443 };
  const signal = AbortSignal.timeout(1000);
  const network = operatorNetwork({}, async () => { throw new Error('DNS should not run'); });
  await expect(network.open(target, signal)).rejects.toMatchObject({ code: 'integration_destination_blocked' });

  const scoped = { HELPRA_DESIGN_EXTERNAL_GIT_ORIGINS: '{"https://git.example.test":["0.0.0.0/0","::/0"]}' };
  for (const denied of [
    { address: '127.0.0.1', family: 4 }, { address: '169.254.169.254', family: 4 }, { address: '::1', family: 6 },
    { address: '::ffff:192.168.0.1', family: 6 }, { address: 'fd00:ec2::254', family: 6 },
  ]) {
    const mixed = operatorNetwork(scoped, async () => [{ address: '8.8.8.8', family: 4 }, denied]);
    await expect(mixed.open(target, signal)).rejects.toMatchObject({ code: 'integration_destination_blocked' });
  }
});
