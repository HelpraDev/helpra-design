import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { DesignError } from '../../contracts/common.js';
import { hashBytes } from '../paths.js';

const position = z.strictObject({ binding: z.string(), upper: z.number().int().nonnegative(), after: z.number().int().nonnegative() });

export class WorkflowCursors {
  private readonly key = randomBytes(32);

  encode(binding: unknown, upper: number, after: number): string {
    const body = Buffer.from(JSON.stringify({ binding: hashBytes(JSON.stringify(binding)), upper, after })).toString('base64url');
    return body + '.' + this.sign(body).toString('base64url');
  }

  decode(binding: unknown, cursor: string | undefined): { upper: number; after: number } | undefined {
    if (!cursor) return;
    try {
      const [body, signature, extra] = cursor.split('.');
      if (!body || !signature || extra !== undefined || !/^[\w-]+$/.test(body) || !/^[\w-]{43}$/.test(signature)) throw new Error();
      const mac = Buffer.from(signature, 'base64url');
      if (mac.toString('base64url') !== signature || !timingSafeEqual(mac, this.sign(body))) throw new Error();
      const value = position.parse(JSON.parse(Buffer.from(body, 'base64url').toString('utf8')));
      if (value.binding !== hashBytes(JSON.stringify(binding))) throw new Error();
      return { upper: value.upper, after: value.after };
    } catch {
      throw new DesignError('cursor_conflict', 'The cursor is stale or belongs to another view.');
    }
  }

  private sign(body: string) { return createHmac('sha256', this.key).update(body).digest(); }
}
