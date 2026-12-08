import type { IncomingMessage, ServerResponse } from 'node:http';
import { confirmEmailInputSchema, externalAccountApi, inviteAcceptInputSchema, publicSecretInputSchema } from '../../contracts/external-account.js';
import { DesignError } from '../../contracts/design-error.js';
import { externalEmail, requireEmail } from './accounts.js';
import { accountInput, expectNoQuery, sendAccount, unavailableAccount, wrongInvitation, wrongVerification } from './account-http-input.js';
import { accountPasswordRecord, type AccountHttpContext } from './account-http-context.js';
import { secretDigest } from './sessions.js';

function requestClosed(request: IncomingMessage, response: ServerResponse): boolean {
  return request.socket.destroyed || response.destroyed || response.writableEnded;
}

export class ExternalPublicAccounts {
  constructor(private readonly context: AccountHttpContext) {}

  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    if (request.method !== 'POST') throw unavailableAccount();
    expectNoQuery(url);
    const { pathname } = url;
    const { auth, store } = this.context;
    const inspect = pathname === externalAccountApi.invitations + '/inspect' || pathname === externalAccountApi.emailChange + '/inspect-new';
    const browser = await auth.checkPublicMutation(request, !inspect);
    if (inspect) {
      const { secret } = await accountInput(request, publicSecretInputSchema);
      const input = { digest: secretDigest(secret), now: Date.now() };
      if (pathname === externalAccountApi.invitations + '/inspect') {
        const invitation = await store.account({ action: 'inspectInvitation', ...input });
        if (!invitation) throw wrongInvitation();
        return sendAccount(response, invitation);
      }
      const flow = await store.account({ action: 'inspectEmailLink', ...input });
      if (!flow) throw wrongVerification();
      return sendAccount(response, flow);
    }
    if (pathname === externalAccountApi.invitations + '/accept') {
      return this.accept(request, response, browser.digest);
    }
    return this.confirmEmail(request, response, browser);
  }

  private async accept(request: IncomingMessage, response: ServerResponse, previous?: string) {
    const { store, auth, writes } = this.context;
    const { secret, name, email: inputEmail, password } = await accountInput(request, inviteAcceptInputSchema);
    const digest = secretDigest(secret);
    const session = auth.prepareSession(previous);
    const state = await auth.passwordWork.run(response, async () => {
      // Check again before expensive work. The transaction still owns all authoritative checks.
      const check = await store.account({ action: 'inspectInvitation', digest, now: Date.now() });
      if (!check) throw wrongInvitation();
      const email = requireEmail(inputEmail ?? check.email ?? '');
      if (check.email && externalEmail(check.email)?.key !== email.key) throw wrongInvitation();
      const passwordRecord = await accountPasswordRecord(password);
      return writes.run(async () => {
        if (requestClosed(request, response)) return;
        return store.account({ action: 'acceptInvitation', digest, email, name, passwordRecord, session: session.grant, now: Date.now() });
      });
    });
    if (state === undefined || requestClosed(request, response)) return;
    if (!state) throw wrongInvitation();
    if (state === 'email_conflict') throw new DesignError('email_conflict', 'This email address is unavailable.');
    session.setCookie(response);
    sendAccount(response, state, 201);
  }

  private async confirmEmail(request: IncomingMessage, response: ServerResponse, browser: { digest?: string; userId?: string }) {
    const { store, auth, writes, transportVersion } = this.context;
    const { secret, password } = await accountInput(request, confirmEmailInputSchema);
    const digest = secretDigest(secret);
    const session = auth.prepareSession(browser.digest);
    const confirm = (passwordRecord?: string) => writes.run(async () => {
      if (requestClosed(request, response)) return;
      const current = browser.digest && await store.readSession({ digest: browser.digest, now: Date.now() });
      const browserUserId = current && current.user.id === browser.userId ? current.user.id : undefined;
      const mailVersion = await transportVersion();
      if (requestClosed(request, response)) return;
      return store.account({ action: 'confirmEmailLink', digest, passwordRecord, browserUserId,
        session: session.grant, transportVersion: mailVersion, now: Date.now() });
    });
    const result = password === undefined ? await confirm() : await auth.passwordWork.run(response, async () => {
      const flow = await store.account({ action: 'inspectEmailLink', digest, now: Date.now() });
      if (flow !== 'recovery') throw wrongVerification();
      return confirm(await accountPasswordRecord(password));
    });
    if (!result || requestClosed(request, response)) return;
    if (result.status === 'invalid') throw wrongVerification();
    if (result.session) session.setCookie(response);
    sendAccount(response, result.session);
  }
}
