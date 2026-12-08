import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { DesignError } from '../../contracts/design-error.js';
import { externalLoginSchema, externalReturnPath, type ExternalAuthState } from '../../contracts/external-auth.js';
import type { ExternalTransportConfiguration } from '../../contracts/external.js';
import { externalEmail, isExternalPassword } from './accounts.js';
import { AnonymousCsrf, assertCsrf, browserSecret } from './csrf.js';
import { authenticationLimit, ExternalPasswordWork } from './password-work.js';
import { verifyExternalPassword } from './passwords.js';
import { assertAuthRequest, readAuthJson } from './request.js';
import { clientNetworkKey, externalAnonymousCookie, externalSessionCookie, requestCookies, secretDigest } from './sessions.js';
import type { ExternalStore } from './store.js';
import { sendJson } from '../http-json.js';

const emptyBody = z.strictObject({});
const proxyFallbackNetworkKey = secretDigest('proxy:unattributed');

export function createExternalAuth(store: ExternalStore, origin: string, config: ExternalTransportConfiguration,
  revokeSession = store.revokeSession) {
  const anonymousCsrf = new AnonymousCsrf();
  const passwordWork = new ExternalPasswordWork();

  function readSession(secret: string | undefined) {
    return secret ? store.readSession({ digest: secretDigest(secret), now: Date.now() }) : Promise.resolve(null);
  }

  async function login(
    request: IncomingMessage, response: ServerResponse, cookies: ReturnType<typeof requestCookies>,
  ): Promise<void> {
    const input = externalLoginSchema.safeParse(await readAuthJson(request));
    if (!input.success) throw new DesignError('invalid_input', 'Enter an email and password.');
    const { email, password } = input.data;
    const returnTo = externalReturnPath(input.data.returnTo ?? '/');
    if (returnTo === undefined) {
      throw new DesignError('invalid_return_path', 'The requested destination is not available.');
    }
    const account = externalEmail(email);
    if (!account || !isExternalPassword(password)) throw new DesignError('invalid_input', 'Enter an email and password.');
    anonymousCsrf.validate(request, cookies.anonymous, Date.now(), true);
    return passwordWork.run(response, async () => {
      const networkKey = clientNetworkKey(request, config)
        ?? (config.mode === 'proxy' ? proxyFallbackNetworkKey : undefined);
      const subject = { emailKey: account.key, networkKey };
      const attempt = await store.beginLogin({ ...subject, now: Date.now() });
      if (attempt.limited) return authenticationLimit(response, attempt.retryAfter);
      const record = attempt.credential;
      if (!await verifyExternalPassword(password, record?.passwordRecord) || !record) {
        await store.recordLoginFailure({ ...subject, now: Date.now() });
        throw new DesignError('unauthorized', 'Email or password is incorrect.');
      }
      if (response.destroyed) return;
      const session = browserSecret();
      const state = await store.createSession({
        credential: { id: record.id, epoch: record.epoch }, emailKey: account.key, digest: secretDigest(session),
        csrfToken: browserSecret(), previous: cookies.session && secretDigest(cookies.session), now: Date.now(),
      });
      if (!state) throw new DesignError('unauthorized', 'Email or password is incorrect.');
      response.setHeader('Set-Cookie', [externalSessionCookie(session), externalAnonymousCookie()]);
      sendJson(response, 200, { ...state, returnTo });
    }, false);
  }

  async function get(response: ServerResponse, cookies: ReturnType<typeof requestCookies>): Promise<void> {
    let state: ExternalAuthState | null = await readSession(cookies.session);
    if (!state) {
      const now = Date.now();
      const anonymous = anonymousCsrf.getOrCreate(cookies.anonymous, now);
      response.setHeader('Set-Cookie', externalAnonymousCookie(anonymous.key, anonymous.expiresAt - now));
      state = { user: null, csrfToken: anonymous.token };
    }
    sendJson(response, 200, state);
  }

  async function logout(
    request: IncomingMessage, response: ServerResponse, cookies: ReturnType<typeof requestCookies>,
  ): Promise<void> {
    const session = await readSession(cookies.session);
    if (!cookies.session || !session) throw new DesignError('unauthorized', 'A browser session is required.');
    assertCsrf(request, session.csrfToken);
    if (!emptyBody.safeParse(await readAuthJson(request)).success) throw new DesignError('invalid_input', 'Invalid logout input.');
    await revokeSession({ digest: secretDigest(cookies.session), now: Date.now() });
    response.setHeader('Set-Cookie', externalSessionCookie());
    sendJson(response, 200, { ok: true });
  }

  async function checkPublicMutation(request: IncomingMessage, consume: boolean) {
    assertAuthRequest(request, origin, true);
    const cookies = requestCookies(request);
    const session = await readSession(cookies.session);
    if (session) assertCsrf(request, session.csrfToken);
    else anonymousCsrf.validate(request, cookies.anonymous, Date.now(), consume);
    return { userId: session?.user.id, digest: cookies.session && secretDigest(cookies.session) };
  }

  function prepareSession(previous?: string) {
    const secret = browserSecret();
    return {
      grant: { digest: secretDigest(secret), csrfToken: browserSecret(), previous },
      setCookie(response: ServerResponse) {
        response.setHeader('Set-Cookie', [externalSessionCookie(secret), externalAnonymousCookie()]);
      },
    };
  }

  return {
    checkPublicMutation, passwordWork, prepareSession,
    hasSession: async (request: IncomingMessage) => Boolean(await readSession(requestCookies(request).session)),
    async activity(request: IncomingMessage, response: ServerResponse): Promise<void> {
      assertAuthRequest(request, origin, true);
      const secret = requestCookies(request).session;
      const session = await readSession(secret);
      if (!secret || !session) throw new DesignError('unauthorized', 'A browser session is required.');
      assertCsrf(request, session.csrfToken);
      if (!emptyBody.safeParse(await readAuthJson(request)).success) throw new DesignError('invalid_input', 'Invalid activity input.');
      if (!await store.touchSession({ digest: secretDigest(secret), now: Date.now() })) {
        throw new DesignError('unauthorized', 'A browser session is required.');
      }
      sendJson(response, 200, { ok: true });
    },
    async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
      const method = request.method;
      if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') {
        response.setHeader('Allow', 'GET, POST, DELETE');
        sendJson(response, 405, { error: { code: 'method_not_allowed' } });
        return;
      }
      assertAuthRequest(request, origin, method !== 'GET');
      const cookies = requestCookies(request);
      if (method === 'POST') return login(request, response, cookies);
      if (method === 'DELETE') return logout(request, response, cookies);
      return get(response, cookies);
    },
  };
}
