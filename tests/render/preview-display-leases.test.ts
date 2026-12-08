import { expect, it } from 'vitest';
import { previewLeaseLifetimeMs } from '../../src/contracts/preview-lease.js';
import { PreviewDisplayLeases } from '../../src/render/preview-display-leases.js';

it('bounds a subject across credentials and bound owners, and opens capacity as soon as leases expire', () => {
 let now = 1;
 const leases = new PreviewDisplayLeases({ subject: 2, global: 3 }, () => now);
 const first = {}, second = {};
 leases.renew(first, 'viewer', 'session-a', 'render-a', 'lease-a');
 leases.renew(second, 'viewer', 'session-b', 'render-b', 'lease-b');
 expect(() => leases.renew(first, 'viewer', 'session-c', 'render-c', 'lease-c')).toThrow(expect.objectContaining({ code: 'resource_limit' }));
 leases.renew(first, 'other', 'session-d', 'render-d', 'lease-d');
 expect(() => leases.renew(second, 'next', 'session-e', 'render-e', 'lease-e')).toThrow(expect.objectContaining({ code: 'resource_limit' }));
 expect(() => leases.renew(second, 'viewer', 'session-a', 'render-b', 'lease-a')).toThrow(expect.objectContaining({ code: 'forbidden' }));
 expect(() => leases.renew(first, 'viewer', 'session-b', 'render-a', 'lease-a')).toThrow(expect.objectContaining({ code: 'forbidden' }));
 leases.release(first, 'session-b', 'render-a', 'lease-a');
 expect(leases.protects(first, 'render-a')).toBe(true);
 now += previewLeaseLifetimeMs;
 leases.renew(second, 'viewer', 'session-c', 'render-c', 'lease-c');
 expect(leases.protects(first, 'render-a')).toBe(false);
 expect(leases.protects(second, 'render-c')).toBe(true);
});
