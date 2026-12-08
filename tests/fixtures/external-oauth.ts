import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { cliClientId, consentSchema, credentialScopes, deviceAuthorizationSchema, deviceGrantType, issuedPatSchema, oauthPaths, oauthTokensSchema, opaqueValue,
  resourcePaths, type CredentialScope, type OAuthResource } from '../../src/contracts/external-credentials.js';
import type { ExternalEditorFixture, FixtureRole } from './external-editor.js';
import { admin } from './external-network.js';

type Session = Awaited<ReturnType<ExternalEditorFixture['session']>>;
const payload = <T>(schema: z.ZodType<T>, body: string) => z.object({ data: schema }).parse(JSON.parse(body)).data;
export const bearer = (token: string) => ({ Authorization: 'Bearer ' + token });

export function authorizationForm(issuer: string, label: string, resources: OAuthResource[] = ['mcp', 'api', 'bridge'],
  scopes: readonly CredentialScope[] = credentialScopes): URLSearchParams {
  const params = new URLSearchParams({ client_id: cliClientId, device_name: label, scope: scopes.join(' ') });
  for (const kind of resources) params.append('resource', issuer + resourcePaths[kind]);
  return params;
}

export function browserRequest(issuer: string, options: { label?: string; redirect?: string; resources?: OAuthResource[];
  scopes?: CredentialScope[] } = {}) {
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(32).toString('base64url');
  const redirect = options.redirect ?? 'http://127.0.0.1:49152/oauth/callback';
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const params = authorizationForm(issuer, options.label ?? 'Fixture terminal', options.resources, options.scopes);
  for (const [name, value] of Object.entries({ response_type: 'code', redirect_uri: redirect,
    code_challenge: challenge, code_challenge_method: 'S256', state })) params.set(name, value);
  return { verifier, state, redirect, challenge, params };
}

export async function prepareConsent(fixture: ExternalEditorFixture, session: Session, input: { kind: 'browser'; query: string }
  | { kind: 'device'; userCode: string }) {
  const result = await fixture.raw(oauthPaths.consent + '/prepare', session.headers, 'POST', input);
  if (result.status !== 200) throw new Error(`Consent preparation failed (${result.status}).`);
  return payload(consentSchema, result.body);
}

export async function decideConsent(fixture: ExternalEditorFixture, session: Session, consent: z.infer<typeof consentSchema>, allow = true) {
  const { kind, id, nonce } = consent;
  const result = await fixture.raw(oauthPaths.consent + '/decision', session.headers, 'POST', { kind, id, nonce, allow });
  if (result.status !== 200) throw new Error(`Consent decision failed (${result.status}).`);
  return payload(z.strictObject({ redirectTo: z.url().optional() }), result.body);
}

export function tokenForm(issuer: string, values: Record<string, string>, resource: OAuthResource = 'mcp') {
  return new URLSearchParams({ client_id: cliClientId, resource: issuer + resourcePaths[resource], ...values });
}

export function codeForm(issuer: string, request: { verifier: string; redirect: string }, code: string, resource: OAuthResource = 'mcp') {
  return tokenForm(issuer, { grant_type: 'authorization_code', code, redirect_uri: request.redirect, code_verifier: request.verifier }, resource);
}

export async function connectDevice(fixture: ExternalEditorFixture, role: FixtureRole, options: Parameters<typeof browserRequest>[1] = {},
  resource: OAuthResource = 'mcp') {
  const request = browserRequest(fixture.controlOrigin, options);
  const session = await fixture.session(role);
  const consent = await prepareConsent(fixture, session, { kind: 'browser', query: '?' + request.params.toString() });
  const decision = await decideConsent(fixture, session, consent);
  const code = opaqueValue.parse(new URL(decision.redirectTo ?? '').searchParams.get('code'));
  const response = await fixture.form(oauthPaths.token, codeForm(fixture.controlOrigin, request, code, resource));
  if (response.status !== 200) throw new Error(`Fixture code exchange failed (${response.status}).`);
  return oauthTokensSchema.parse(JSON.parse(response.body));
}

export async function connectHeadlessDevice(fixture: ExternalEditorFixture, session: Session, label: string) {
  const issuer = fixture.controlOrigin;
  const issued = await fixture.form(oauthPaths.deviceAuthorization, authorizationForm(issuer, label, ['mcp']));
  if (issued.status !== 200) throw new Error(`Fixture device authorization failed (${issued.status}).`);
  const { device_code, user_code } = deviceAuthorizationSchema.parse(JSON.parse(issued.body));
  await decideConsent(fixture, session, await prepareConsent(fixture, session, { kind: 'device', userCode: user_code }));
  const response = await fixture.form(oauthPaths.token, tokenForm(issuer, { grant_type: deviceGrantType, device_code }));
  if (response.status !== 200) throw new Error(`Fixture device exchange failed (${response.status}).`);
  return oauthTokensSchema.parse(JSON.parse(response.body));
}

export function patInput(label: string, days = 7, scopes?: CredentialScope[]) {
  return { label, days, scopes, password: admin.password };
}

export async function issuePat(fixture: ExternalEditorFixture, session: Session, label = 'Fixture PAT', scopes?: CredentialScope[]) {
  const response = await fixture.raw(oauthPaths.tokens, { ...session.headers, 'Idempotency-Key': randomUUID() },
    'POST', patInput(label, 7, scopes));
  if (response.status !== 201) throw new Error(`PAT creation failed (${response.status}).`);
  return payload(issuedPatSchema, response.body);
}

export const readPayload = payload;
