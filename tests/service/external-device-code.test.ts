import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cliClientId, deviceAuthorizationSchema, deviceGrantType, oauthPaths, oauthTokensSchema } from '../../src/contracts/external-credentials.js';
import { secretDigest } from '../../src/service/external/sessions.js';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { authorizationForm, decideConsent, prepareConsent, tokenForm } from '../fixtures/external-oauth.js';

describe('external Device Authorization Grant', () => {
  let fixture: ExternalEditorFixture;
  beforeAll(async () => { fixture = await externalEditorFixture(); });
  afterAll(async () => { await fixture?.close(); });

  async function start() {
    const issued = await fixture.form(oauthPaths.deviceAuthorization,
      authorizationForm(fixture.controlOrigin, 'Headless workstation', ['mcp']));
    expect(issued.status).toBe(200);
    return deviceAuthorizationSchema.parse(JSON.parse(issued.body));
  }

  it('enforces poll interval and resource binding, binds comparison to the chosen browser, and exchanges once', async () => {
    const requested = await start();
    expect(requested.verification_uri).toBe(fixture.controlOrigin + '/device');
    expect(requested.expires_in).toBe(600);
    expect(requested.interval).toBe(5);
    const client = await fixture.session('client');
    const designer = await fixture.session('designer');
    const form = (resource: 'mcp' | 'api') => tokenForm(fixture.controlOrigin, {
      grant_type: deviceGrantType, device_code: requested.device_code,
    }, resource);
    await fixture.raw('/device?user_code=' + requested.user_code, client.headers);
    expect(JSON.parse((await fixture.form(oauthPaths.token, form('api'))).body)).toEqual({ error: 'invalid_target' });
    expect(JSON.parse((await fixture.form(oauthPaths.token, form('mcp'))).body)).toEqual({ error: 'authorization_pending' });
    expect(JSON.parse((await fixture.form(oauthPaths.token, form('mcp'))).body)).toEqual({ error: 'slow_down' });
    const request = { kind: 'device' as const, userCode: requested.user_code };
    const consent = await prepareConsent(fixture, client, request);
    expect(consent.compareCode).toBe(requested.user_code);
    expect(consent.user.id).toBe(fixture.memberIds.client);
    expect((await fixture.raw(oauthPaths.consent + '/prepare', designer.headers, 'POST', request)).status).toBe(400);
    expect((await fixture.raw(oauthPaths.consent + '/decision', designer.headers, 'POST',
      { kind: consent.kind, id: consent.id, nonce: consent.nonce, allow: true })).status).toBe(400);
    expect(await decideConsent(fixture, client, consent)).toEqual({});
    const poll = { action: 'pollDevice', issuer: fixture.controlOrigin, clientId: cliClientId,
      digest: secretDigest(requested.device_code), resource: 'mcp' } as const;
    const exchanged = await fixture.store.oauth({ ...poll, now: Date.now() + 11_000 });
    expect(oauthTokensSchema.safeParse(exchanged).success).toBe(true);
    expect(await fixture.store.oauth({ ...poll, now: Date.now() + 22_000 })).toEqual({ error: 'invalid_grant' });
  });

  it('returns denial, then expiry, and rate-limits incorrect comparison codes', async () => {
    const requested = await start();
    const browser = await fixture.session('admin');
    const consent = await prepareConsent(fixture, browser, { kind: 'device', userCode: requested.user_code });
    expect(await decideConsent(fixture, browser, consent, false)).toEqual({});
    const form = tokenForm(fixture.controlOrigin, { grant_type: deviceGrantType, device_code: requested.device_code });
    expect(JSON.parse((await fixture.form(oauthPaths.token, form)).body)).toEqual({ error: 'access_denied' });

    const guesses = await fixture.session('developer');
    for (let attempt = 0; attempt < 8; attempt++) {
      expect((await fixture.raw(oauthPaths.consent + '/prepare', guesses.headers, 'POST', { kind: 'device', userCode: 'IIII-OOOO' })).status).toBe(400);
    }
    const limited = await fixture.raw(oauthPaths.consent + '/prepare', guesses.headers, 'POST', { kind: 'device', userCode: 'IIII-OOOO' });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(await fixture.store.oauth({ action: 'pollDevice', issuer: fixture.controlOrigin, clientId: cliClientId,
      digest: secretDigest(requested.device_code), resource: 'mcp', now: Date.now() + 601_000 })).toEqual({ error: 'expired_token' });
  });
});
