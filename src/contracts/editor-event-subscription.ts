import { z } from 'zod';
import { idSchema } from './common.schemas.js';
import { DesignError } from './design-error.js';

export const maxEventCopies = 64;
const eventCopyIdsSchema = z.array(idSchema).max(maxEventCopies);

export function readEventSubscription(url: URL, allowHome: boolean): { copies: string[]; multiplex: boolean } {
  const params = url.searchParams;
  if (allowHome && !params.size) return { copies: [], multiplex: false };
  if (params.size === 1 && params.has('workingCopyId')) {
    const copy = idSchema.safeParse(params.get('workingCopyId'));
    if (copy.success) return { copies: [copy.data], multiplex: false };
  }
  if (params.has('workingCopyIds') && params.size === params.getAll('workingCopyIds').length) {
    const values = params.getAll('workingCopyIds');
    if (allowHome && values.length === 1 && values[0] === '') return { copies: [], multiplex: true };
    const copies = eventCopyIdsSchema.safeParse(values);
    if (copies.success) return { copies: [...new Set(copies.data)], multiplex: true };
  }
  throw new DesignError('invalid_input', 'Invalid event subscription.');
}
