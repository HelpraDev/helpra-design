import type { IncomingMessage, ServerResponse } from 'node:http';
import { DesignError } from '../../contracts/design-error.js';
import { isExternalPassword, isNewExternalPassword } from './accounts.js';
import type { createExternalAuth } from './auth-http.js';
import { authenticationLimit } from './password-work.js';
import { hashExternalPassword, verifyExternalPassword } from './passwords.js';
import { forbidden } from './policy.js';
import type { ExternalStore } from './store.js';
import type { ExternalSubjects, Subject } from './subjects.js';
import type { WriteFence } from './write-fence.js';

export class AccountHttpContext {
  constructor(readonly store: ExternalStore, readonly subjects: ExternalSubjects, readonly writes: WriteFence,
    readonly auth: ReturnType<typeof createExternalAuth>, readonly origin: string, readonly transportVersion: () => Promise<number | null>) {}

  async human(request: IncomingMessage): Promise<Subject> {
    const subject = await this.subjects.authenticate(request, 'http');
    if (subject.kind !== 'human') throw forbidden();
    return subject;
  }

  async admin(request: IncomingMessage): Promise<Subject> {
    const principal = await this.human(request);
    if (principal.globalRole !== 'Admin') throw forbidden();
    return principal;
  }

  async requireCurrent(principal: Subject, admin = false): Promise<void> {
    const subject = await this.subjects.refresh(principal, 'http');
    if (admin && subject.globalRole !== 'Admin') throw forbidden();
  }

  write<T>(subject: Subject, task: () => Promise<T>, admin = false) {
    return this.writes.run(async () => {
      await this.requireCurrent(subject, admin);
      return task();
    });
  }

  reauthenticate<T>(response: ServerResponse, subject: Subject, password: string, next: () => Promise<T>) {
    if (!isExternalPassword(password)) throw new DesignError('invalid_password', 'Enter a valid password.');
    const identity = { userId: subject.userId, epoch: subject.authEpoch };
    return this.auth.passwordWork.run(response, async () => {
      const check = await this.store.account({ action: 'beginReauth', ...identity, now: Date.now() });
      if (check.retryAfter) return authenticationLimit(response, check.retryAfter);
      if (!check.record) throw new DesignError('unauthorized', 'Sign in again.');
      if (!await verifyExternalPassword(password, check.record)) {
        await this.store.account({ action: 'recordReauthFailure', ...identity, now: Date.now() });
        throw new DesignError('wrong_current_password', 'The current password is incorrect.');
      }
      return next();
    });
  }
}

export function accountPasswordRecord(password: string): Promise<string> {
  if (!isNewExternalPassword(password)) throw new DesignError('invalid_password', 'The password must contain at least 12 characters and at most 1024 bytes.');
  return hashExternalPassword(password);
}
