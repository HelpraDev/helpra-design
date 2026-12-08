import { previewLeaseLifetimeMs } from '../contracts/preview-lease.js';
import { DesignError } from '../contracts/common.js';

interface Lease {
 owner: object;
 subject: string;
 credential: string;
 render: string;
 expires: number;
}
const limits = { global: 4096, subject: 512 };

export class PreviewDisplayLeases {
 private readonly entries = new Map<string, Lease>();
 private readonly subjects = new Map<string, number>();
 private readonly renders = new Map<object, Map<string, number>>();

 constructor(private readonly quota = limits, private readonly clock = () => performance.now()) {}

 renew(owner: object, subject: string, credential: string, render: string, leaseId: string): void {
  const now = this.clock();
  this.prune(now);
  const current = this.entries.get(leaseId);
  if (current && (current.credential !== credential || current.owner !== owner || current.render !== render || current.subject !== subject)) {
   throw new DesignError('forbidden', 'Display lease belongs to another preview');
  }
  if (!current && (this.entries.size >= this.quota.global || (this.subjects.get(subject) ?? 0) >= this.quota.subject)) {
   throw new DesignError('resource_limit', 'Preview display lease capacity is full');
  }
  if (current) this.remove(leaseId, current);
  this.entries.set(leaseId, { owner, render, subject, credential, expires: now + previewLeaseLifetimeMs });
  this.subjects.set(subject, (this.subjects.get(subject) ?? 0) + 1);
  const byRender = this.renders.get(owner) ?? new Map<string, number>();
  byRender.set(render, (byRender.get(render) ?? 0) + 1);
  this.renders.set(owner, byRender);
 }

 release(owner: object, credential: string, render: string, leaseId: string): void {
  const current = this.entries.get(leaseId);
  if (current?.credential === credential && current.owner === owner && current.render === render) this.remove(leaseId, current);
 }

 protects(owner: object, render: string): boolean {
  this.prune(this.clock());
  return this.renders.get(owner)?.has(render) ?? false;
 }

 close(owner: object): void {
  for (const [key, lease] of this.entries) if (lease.owner === owner) this.remove(key, lease);
 }

 private prune(now: number): void {
  // Renewals are moved to the end, and every lease has the same TTL.
  for (const [key, lease] of this.entries) {
   if (lease.expires > now) break;
   this.remove(key, lease);
  }
 }

 private remove(key: string, lease: Lease): void {
  this.entries.delete(key);
  const decrement = (map: Map<string, number>, key: string) => {
   const count = map.get(key) ?? 0;
   if (count <= 1) map.delete(key);
   else map.set(key, count - 1);
  };
  decrement(this.subjects, lease.subject);
  const byRender = this.renders.get(lease.owner);
  if (byRender) {
   decrement(byRender, lease.render);
   if (!byRender.size) this.renders.delete(lease.owner);
  }
 }
}

export const previewDisplayLeases = new PreviewDisplayLeases();
