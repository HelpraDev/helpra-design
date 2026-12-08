import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cliClientId, oauthPaths, oauthTokensSchema, opaqueValue, resourcePaths } from '../../src/contracts/external-credentials.js';
import { secretDigest } from '../../src/service/external/sessions.js';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { bearer, browserRequest, codeForm, connectDevice, decideConsent, prepareConsent, tokenForm } from '../fixtures/external-oauth.js';
import { openExternalMcp } from '../fixtures/external-mcp.js';

describe('external OAuth authorization code and rotation', () => {
  let fixture: ExternalEditorFixture;
  beforeAll(async () => { fixture = await externalEditorFixture(); });
  afterAll(async () => { await fixture?.close(); });

  it('publishes metadata for the configured issuer and challenges missing MCP credentials', async () => {
    const issuer = fixture.controlOrigin;
    const server = await fixture.raw(oauthPaths.metadata);
    expect(JSON.parse(server.body)).toMatchObject({ issuer, code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true, token_endpoint: issuer + oauthPaths.token,
      device_authorization_endpoint: issuer + oauthPaths.deviceAuthorization });
    expect(JSON.parse((await fixture.raw(oauthPaths.resourceMetadata)).body)).toMatchObject({
      resource: issuer + resourcePaths.mcp, authorization_servers: [issuer],
    });
    const response = await fixture.raw('/mcp');
    expect(response.status).toBe(401);
    expect(response.headers['www-authenticate']).toBe(`Bearer resource_metadata="${issuer}${oauthPaths.resourceMetadata}"`);
    expect((await fixture.raw(oauthPaths.metadata, {}, 'POST', {})).status).toBe(405);
  });

  it('validates S256, client, exact loopback redirect, issuer, session and CSRF before exchanging a one-use code', async () => {
    const issuer = fixture.controlOrigin;
    const request = browserRequest(issuer);
    const designer = await fixture.session('designer');
    const client = await fixture.session('client');
    const prepare = (params: URLSearchParams, headers = designer.headers) => fixture.raw(oauthPaths.consent + '/prepare',
      headers, 'POST', { kind: 'browser', query: '?' + params.toString() });
    for (const [name, value] of [
      ['code_challenge_method', 'plain'], ['client_id', 'unregistered'], ['resource', 'https://other.example/mcp'],
      ['redirect_uri', 'https://other.example/oauth/callback'], ['redirect_uri', request.redirect + '?extra=1'],
      ['redirect_uri', 'http://localhost:49152/oauth/callback'], ['redirect_uri', 'http://127.0.0.1:49152/not-callback'],
    ] as const) {
      const invalid = new URLSearchParams(request.params);
      invalid.set(name, value);
      expect((await prepare(invalid)).status, name).toBe(400);
    }
    const duplicate = new URLSearchParams(request.params);
    duplicate.append('state', request.state);
    expect((await prepare(duplicate)).status).toBe(400);
    expect((await prepare(request.params, { ...designer.headers, 'X-CSRF-Token': '' })).status).toBe(403);
    const consent = await prepareConsent(fixture, designer, { kind: 'browser', query: '?' + request.params.toString() });
    expect(consent.user.id).toBe(fixture.memberIds.designer);
    expect(consent.permissions).toContain('canvas.edit');
    expect((await prepare(request.params, client.headers)).status).toBe(400);
    const proof = { kind: consent.kind, id: consent.id, nonce: consent.nonce, allow: true };
    expect((await fixture.raw(oauthPaths.consent + '/decision', client.headers, 'POST', proof)).status).toBe(400);
    const newDesignerSession = await fixture.session('designer');
    const rebound = await prepareConsent(fixture, newDesignerSession, { kind: 'browser', query: '?' + request.params.toString() });
    expect(rebound.nonce).not.toBe(consent.nonce);
    expect((await fixture.raw(oauthPaths.consent + '/decision', designer.headers, 'POST', proof)).status).toBe(400);
    const accepted = await decideConsent(fixture, newDesignerSession, rebound);
    const callback = new URL(accepted.redirectTo ?? '');
    expect(callback.origin + callback.pathname).toBe(request.redirect);
    expect(callback.searchParams.get('state')).toBe(request.state);
    expect(callback.searchParams.get('iss')).toBe(issuer);
    expect((await fixture.raw(oauthPaths.consent + '/decision', newDesignerSession.headers, 'POST',
      { ...proof, nonce: rebound.nonce })).status).toBe(400);
    const code = opaqueValue.parse(callback.searchParams.get('code'));
    const form = codeForm(issuer, request, code);
    for (const [name, value, error] of [
      ['code_verifier', randomBytes(32).toString('base64url'), 'invalid_grant'],
      ['redirect_uri', 'http://127.0.0.1:49153/oauth/callback', 'invalid_grant'],
      ['client_id', 'unregistered', 'invalid_client'],
      ['resource', 'https://other.example/mcp', 'invalid_target'],
    ] as const) {
      const altered = new URLSearchParams(form);
      altered.set(name, value);
      expect(JSON.parse((await fixture.form(oauthPaths.token, altered)).body)).toEqual({ error });
    }
    expect((await fixture.form(oauthPaths.token, form, { Cookie: designer.headers.Cookie })).status).toBe(400);
    const exchange = await fixture.form(oauthPaths.token, form);
    expect(exchange.status).toBe(200);
    expect(exchange.headers['cache-control']).toBe('no-store');
    const tokens = oauthTokensSchema.parse(JSON.parse(exchange.body));
    expect(tokens.resource).toBe(issuer + '/mcp');
    expect(tokens.expires_in).toBeLessThanOrEqual(900);
    expect(JSON.parse((await fixture.form(oauthPaths.token, form)).body)).toEqual({ error: 'invalid_grant' });
    expect((await fixture.raw(oauthPaths.identity, bearer(tokens.access_token))).status).toBe(401);
    expect(await fixture.store.oauth({ action: 'authenticate', issuer: 'https://other.example',
      resource: 'mcp', digest: secretDigest(tokens.access_token), touch: false, now: Date.now() })).toBeNull();
  });

  it('returns denial without creating a grant and rejects an expired authorization code', async () => {
    const issuer = fixture.controlOrigin;
    const { headers } = await fixture.session('client');
    const denied = browserRequest(issuer);
    const session = await fixture.session('client');
    const view = await prepareConsent(fixture, session, { kind: 'browser', query: '?' + denied.params });
    const callback = new URL((await decideConsent(fixture, session, view, false)).redirectTo ?? '');
    expect(Object.fromEntries(callback.searchParams)).toEqual({ iss: issuer, state: denied.state, error: 'access_denied' });
    expect(JSON.parse((await fixture.raw(oauthPaths.devices, headers)).body)).toEqual({ ok: true, data: [] });

    const accepted = browserRequest(issuer);
    const pending = await prepareConsent(fixture, session, { kind: 'browser', query: '?' + accepted.params });
    const decision = await decideConsent(fixture, session, pending);
    const code = opaqueValue.parse(new URL(decision.redirectTo ?? '').searchParams.get('code'));
    expect(await fixture.store.oauth({ action: 'redeemCode', issuer, clientId: cliClientId, digest: secretDigest(code),
      resource: 'mcp', redirectUri: accepted.redirect, challenge: accepted.challenge, now: Date.now() + 91_000 }))
      .toEqual({ error: 'invalid_grant' });
  });

  it('separates resource access tokens and revokes the full family after a concurrent reuse', async () => {
    const { controlOrigin: issuer } = fixture;
    const initial = await connectDevice(fixture, 'reviewer', { resources: ['mcp', 'api'] });
    const initialMcp = await openExternalMcp(fixture, bearer(initial.access_token).Authorization);
    const refresh = (refresh_token: string, resource: 'mcp' | 'api' | 'bridge') =>
      fixture.form(oauthPaths.token, tokenForm(issuer, { grant_type: 'refresh_token', refresh_token }, resource));
    expect(JSON.parse((await refresh(initial.refresh_token, 'bridge')).body)).toEqual({ error: 'invalid_target' });
    const api = oauthTokensSchema.parse(JSON.parse((await refresh(initial.refresh_token, 'api')).body));
    expect(api.resource).toBe(issuer + '/api');
    expect((await fixture.raw(oauthPaths.identity, bearer(api.access_token))).status).toBe(200);
    expect((await fixture.raw('/mcp', bearer(api.access_token))).status).toBe(401);
    expect((await initialMcp.request('tools/list')).status).toBe(200);

    const responses = await Promise.all([refresh(api.refresh_token, 'mcp'), refresh(api.refresh_token, 'mcp')]);
    expect(responses.map(result => result.status).sort()).toEqual([200, 400]);
    const newTokens = oauthTokensSchema.parse(JSON.parse(responses.find(result => result.status === 200)?.body ?? 'null'));
    expect(JSON.parse(responses.find(result => result.status === 400)?.body ?? 'null')).toEqual({ error: 'invalid_grant' });
    expect((await initialMcp.request('tools/list')).status).toBe(401);
    expect((await fixture.raw(oauthPaths.identity, bearer(api.access_token))).status).toBe(401);
    expect((await fixture.raw('/mcp', bearer(newTokens.access_token))).status).toBe(401);
    expect((await refresh(newTokens.refresh_token, 'mcp')).status).toBe(400);
  });
});
