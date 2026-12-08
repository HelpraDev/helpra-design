import type { ServerResponse } from 'node:http';
import { DesignError } from '../../contracts/design-error.js';

export function authenticationLimit(response: ServerResponse, seconds = 1): never {
  response.setHeader('Retry-After', seconds);
  throw new DesignError('resource_limit', 'Too many authentication attempts. Try again later.');
}

/** One scrypt derivation uses about 128 MiB. Only one account request can hash at a time. */
export class ExternalPasswordWork {
  private active = false;
  private readonly waiting: Array<() => void> = [];

  async run<T>(response: ServerResponse, work: () => Promise<T>, wait = true): Promise<T> {
    if (this.active) {
      if (!wait || this.waiting.length >= 3) return authenticationLimit(response);
      await new Promise<void>(resolve => this.waiting.push(resolve));
    } else this.active = true;
    try {
      if (response.destroyed) throw new DesignError('unavailable', 'The authentication request was closed.');
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active = false;
    }
  }
}
