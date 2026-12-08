import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { DesignError } from '../../contracts/design-error.js';
import { externalCsrfSchema } from '../../contracts/external-auth.js';
import { header } from './request.js';

export const anonymousLifetimeMs = 10 * 60_000;
const anonymousCapacity = 2048;

export function browserSecret(): string {
  return randomBytes(32).toString('base64url');
}

export class InvalidCsrf extends DesignError {
  constructor() { super('forbidden', 'Invalid CSRF token.'); }
}

export function assertCsrf(request: IncomingMessage, expected: string | undefined): void {
  const value = header(request, 'x-csrf-token');
  if (!expected || !value || !externalCsrfSchema.safeParse(value).success ||
      !timingSafeEqual(Buffer.from(expected), Buffer.from(value))) {
    throw new InvalidCsrf();
  }
}

interface AnonymousSession { key: string; token: string; expiresAt: number }

export class AnonymousCsrf {
  private readonly sessions = new Map<string, AnonymousSession>();

  getOrCreate(key: string | undefined, now: number): AnonymousSession {
    const existing = this.find(key, now);
    if (existing) return existing;
    for (const [key, value] of this.sessions) {
      if (value.expiresAt > now && this.sessions.size < anonymousCapacity) break;
      this.sessions.delete(key);
    }
    const session = { key: browserSecret(), token: browserSecret(), expiresAt: now + anonymousLifetimeMs };
    this.sessions.set(session.key, session);
    return session;
  }

  validate(request: IncomingMessage, key: string | undefined, now: number, consume: boolean): void {
    const session = this.find(key, now);
    assertCsrf(request, session?.token);
    if (session && consume) this.sessions.delete(session.key);
  }

  private find(key: string | undefined, now: number): AnonymousSession | undefined {
    if (!key) return;
    const session = this.sessions.get(key);
    if (session && session.expiresAt > now) return session;
    this.sessions.delete(key);
  }
}
