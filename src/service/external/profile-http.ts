import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { accountNameSchema, emailAddressInputSchema, externalAccountApi, passwordChangeInputSchema, verifyOldCodeSchema } from '../../contracts/external-account.js';
import { DesignError } from '../../contracts/design-error.js';
import { requireEmail } from './accounts.js';
import { accountConflict, accountInput, expectNoQuery, sendAccount, unavailableAccount, versionHeader } from './account-http-input.js';
import { accountPasswordRecord, type AccountHttpContext } from './account-http-context.js';
import type { Subject } from './subjects.js';

const base = externalAccountApi.me;

export class ExternalProfileHttp {
  constructor(private readonly context: AccountHttpContext) {}

  private async readProfile(subject: Subject) {
    const data = await this.context.store.account({ action: 'readProfile', userId: subject.userId,
      epoch: subject.authEpoch, mailEnabled: await this.context.transportVersion() !== null });
    if (!data) throw new DesignError('unauthorized', 'Sign in again.');
    return data;
  }

  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    expectNoQuery(url);
    const { context: ctx } = this;
    const subject = await ctx.human(request);
    const identity = { userId: subject.userId, epoch: subject.authEpoch };
    const { pathname } = url;
    if (pathname === base && request.method === 'GET') {
      const profile = await this.readProfile(subject);
      await ctx.requireCurrent(subject);
      return sendAccount(response, profile);
    }
    if (pathname === base && request.method === 'PATCH') {
      const { name } = await accountInput(request, z.strictObject({ name: accountNameSchema }));
      const version = versionHeader(request);
      const profile = await ctx.write(subject, async () => {
        if (!await ctx.store.account({ action: 'changeName', ...identity, name, version, now: Date.now() })) throw accountConflict();
        return this.readProfile(subject);
      });
      return sendAccount(response, profile);
    }
    if (pathname === base + '/password' && request.method === 'POST') {
      const { currentPassword, password } = await accountInput(request, passwordChangeInputSchema);
      const version = versionHeader(request);
      const session = ctx.auth.prepareSession(subject.credentialId);
      const data = await ctx.reauthenticate(response, subject, currentPassword, async () => {
        const passwordRecord = await accountPasswordRecord(password);
        return ctx.write(subject, () => ctx.store.account({ action: 'changePassword', ...identity, passwordRecord,
          session: session.grant, version, now: Date.now() }));
      });
      if (!data) throw accountConflict();
      session.setCookie(response);
      return sendAccount(response, data);
    }
    if (request.method !== 'POST') throw unavailableAccount();
    const verifyingCode = pathname === externalAccountApi.emailChange + '/verify-old';
    if (pathname !== externalAccountApi.emailChange && !verifyingCode) throw unavailableAccount();
    const currentTransport = async () => {
      const version = await ctx.transportVersion();
      if (version === null) throw new DesignError('mail_disabled', 'Contact an administrator to change your email.');
      return version;
    };
    await currentTransport();
    const version = versionHeader(request);
    if (verifyingCode) {
      const { challengeId: id, code } = await accountInput(request, verifyOldCodeSchema);
      const data = await ctx.write(subject, async () => ctx.store.account({ action: 'verifyOldCode', ...identity, version, id,
        code, now: Date.now(), origin: ctx.origin, transportVersion: await currentTransport() }));
      if (!data) throw new DesignError('invalid_email_challenge', 'The verification request expired or changed.');
      return sendAccount(response, data);
    }
    const input = await accountInput(request, emailAddressInputSchema);
    const email = requireEmail(input.email);
    const data = await ctx.reauthenticate(response, subject, input.currentPassword, () =>
      ctx.write(subject, async () => ctx.store.account({ action: 'startEmailChange', ...identity, version, email,
        now: Date.now(), transportVersion: await currentTransport() })));
    if (data === 'email_unavailable') throw new DesignError('email_conflict', 'This email is unavailable.');
    if (data === 'conflict') throw accountConflict();
    return sendAccount(response, data, 201);
  }
}
