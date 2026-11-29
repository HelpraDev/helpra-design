import { createHash, randomBytes } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import { atomicProjectWrite, isMissing, readProjectBytes, resolveProjectPath } from '../project/paths.js';
import { equal } from './security.js';

const cookie = '__Host-hd_session';
const duration = 30 * 24 * 60 * 60;
const flags = 'Path=/; HttpOnly; Secure; SameSite=Strict';
const loginSchema = z.strictObject({ token: z.string().min(1).max(1024) });
const sessionSchema = z.strictObject({ expires: z.number().int().positive(), owner: z.string() });
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export class RemoteSessions {
  private readonly owner: string;
  constructor(private readonly directory: string, token: string) {
    this.owner = hash(token);
  }

  private credential(request: IncomingMessage): string | undefined {
    const matches = request.headers.cookie?.split(';').map(part => part.trim())
      .filter(part => part.startsWith(cookie + '=')) ?? [];
    const value = matches.length === 1 ? matches[0]?.slice(cookie.length + 1) : undefined;
    return value && /^[a-zA-Z0-9_-]{43}$/.test(value) ? value : undefined;
  }

  async login(request: IncomingMessage, response: ServerResponse, input: unknown, origin: string) {
    if (request.headers.origin !== origin || request.headers['sec-fetch-site'] !== 'same-origin') {
      throw new DesignError('forbidden', 'Login requires a same-origin browser request');
    }
    const parsed = loginSchema.safeParse(input);
    if (!parsed.success || !equal(hash(parsed.data.token), this.owner)) throw new DesignError('unauthorized', 'The owner key is invalid');
    await this.revoke(request);
    const value = randomBytes(32).toString('base64url');
    await atomicProjectWrite(this.directory, `auth-sessions/${hash(value)}.json`, JSON.stringify({
      expires: Date.now() + duration * 1000, owner: this.owner,
    }), true);
    response.setHeader('Set-Cookie', `${cookie}=${value}; ${flags}; Max-Age=${duration}`);
  }

  async principal(request: IncomingMessage): Promise<string | undefined> {
    const value = this.credential(request);
    if (!value) return undefined;
    const key = hash(value);
    try {
      const entry = sessionSchema.parse(JSON.parse((await readProjectBytes(this.directory, `auth-sessions/${key}.json`, true)).toString()));
      if (!equal(entry.owner, this.owner) || entry.expires <= Date.now()) return undefined;
      return key;
    } catch (error) { if (isMissing(error)) return undefined; throw error; }
  }

  private async revoke(request: IncomingMessage) {
    const value = this.credential(request);
    if (!value) return;
    const filename = await resolveProjectPath(this.directory, `auth-sessions/${hash(value)}.json`, { internal: true });
    await unlink(filename).catch(error => { if (!isMissing(error)) throw error; });
  }

  async logout(request: IncomingMessage, response: ServerResponse) {
    await this.revoke(request);
    response.setHeader('Set-Cookie', `${cookie}=; ${flags}; Max-Age=0`);
  }
}
