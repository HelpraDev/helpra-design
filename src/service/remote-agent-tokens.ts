import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import { acquireSourceLock } from '../project/locks.js';
import { atomicProjectWrite, isMissing, readProjectBytes } from '../project/paths.js';
import { equal } from './security.js';

const filename = 'tokens.json';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const record = z.strictObject({
  owner: z.string().regex(/^[a-f0-9]{64}$/),
  hashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(64),
});

export class RemoteAgentTokens {
  private readonly owner: string;

  constructor(private readonly directory: string, ownerKey: string) {
    this.owner = hash(ownerKey);
  }

  private async hashes(): Promise<string[]> {
    try {
      const data = record.parse(JSON.parse((await readProjectBytes(this.directory, filename, true)).toString()));
      return equal(data.owner, this.owner) ? data.hashes : [];
    } catch (error) { if (isMissing(error)) return []; throw error; }
  }

  async issue(): Promise<string> {
    const release = await acquireSourceLock(this.directory, 'tokens.lock');
    try {
      const hashes = await this.hashes();
      if (hashes.length >= 64) throw new DesignError('resource_limit', 'Agent credential limit reached');
      const token = 'hd_agt_' + randomBytes(32).toString('base64url');
      const updated = { owner: this.owner, hashes: [...hashes, hash(token)] };
      await atomicProjectWrite(this.directory, filename, JSON.stringify(updated), true);
      return token;
    } finally { await release(); }
  }

  async has(request: IncomingMessage): Promise<boolean> {
    const authorization = request.headers.authorization;
    if (!authorization || !/^Bearer hd_agt_[A-Za-z0-9_-]{43}$/.test(authorization)) return false;
    if (request.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === 'authorization').length !== 1) return false;
    const requested = hash(authorization.slice(7));
    return (await this.hashes()).some(candidate => equal(candidate, requested));
  }
}
