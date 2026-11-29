import { createHmac, timingSafeEqual } from 'node:crypto';
import { reviewImageSchema } from '../contracts/review-image.js';

const resourceIdPattern = /^review_image_[a-f0-9]{64}_[a-f0-9]{64}$/;
const ttl = 30 * 60_000;

export class ReviewResourceLinks {
  constructor(private readonly secret: string) {}

  private signature(id: string, expiry: string) {
    return createHmac('sha256', this.secret).update('review-image\0').update(id).update('\0').update(expiry).digest();
  }

  resolve(pathname: string, params: URLSearchParams) {
    const match = /^\/api\/resources\/(.+)$/.exec(pathname);
    const id = match?.[1];
    const ticket = params.get('ticket');
    if (!id || !resourceIdPattern.test(id) || !ticket || [...params.keys()].length !== 1) return undefined;
    const parsed = /^(\d{13})-([a-f0-9]{64})$/.exec(ticket);
    const expiry = parsed?.[1], signature = parsed?.[2];
    if (!expiry || !signature || Date.now() > Number(expiry)) return undefined;
    return timingSafeEqual(Buffer.from(signature, 'hex'), this.signature(id, expiry)) ? id : undefined;
  }

  sign(payload: unknown): unknown {
    if (Array.isArray(payload)) return payload.map(item => this.sign(item));
    if (!payload || typeof payload !== 'object') return payload;
    if ('resourceUri' in payload && 'attachmentId' in payload) {
      const parsed = reviewImageSchema.safeParse(payload);
      if (parsed.success) {
        const id = parsed.data.resourceUri.split('/').at(-1);
        if (id && resourceIdPattern.test(id)) {
          const expiry = String(Date.now() + ttl);
          const ticket = `${expiry}-${this.signature(id, expiry).toString('hex')}`;
          return { ...parsed.data, url: `/api/resources/${id}?ticket=${ticket}` };
        }
      }
    }
    return Object.fromEntries(Object.entries(payload).map(([key, value]) => [key, this.sign(value)]));
  }
}
