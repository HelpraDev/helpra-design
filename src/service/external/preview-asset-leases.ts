import { DesignError } from '../../contracts/design-error.js';
import { previewGrantExpired, type PreviewLeaseInput } from '../../contracts/preview-lease.js';
import type { ExternalGrants } from './grants.js';
import type { ResourceGrant } from './project-protocol.js';
import { secretDigest } from './sessions.js';
import type { ExternalStore } from './store.js';
import type { Subject } from './subjects.js';
import { previewClockSample } from './preview-lease-clock.js';

export const expiredPreview = () => new DesignError(previewGrantExpired, 'Preview read credential expired.');

export class PreviewAssetLeases {
 private readonly writes = new Map<string, Promise<void>>();

 constructor(private readonly grants: ExternalGrants, private readonly store: ExternalStore) {}

 async register(input: PreviewLeaseInput, subject: Subject, retain: () => Promise<void>): Promise<void> {
  if (!input.assets && !input.release) return retain();
  const id = input.leaseId;
  const write = Promise.resolve(this.writes.get(id)).catch(() => undefined).then(() => this.update(input, subject, retain));
  this.writes.set(id, write);
  try { await write; }
  finally { if (this.writes.get(id) === write) this.writes.delete(id); }
 }

 private async update(input: PreviewLeaseInput, subject: Subject, retain: () => Promise<void>): Promise<void> {
  const { leaseId, workingCopyId, renderId } = input;
  const displayDigest = input.displayKey && secretDigest(input.displayKey);
  if (input.release) {
   await this.store.access({ action: 'releasePreviewAssetLease', leaseId, workingCopyId, renderId,
    credentialId: subject.credentialId, displayDigest, grantDigest: input.grant && secretDigest(input.grant) });
   return retain();
  }
  if (!input.grant || !displayDigest) throw expiredPreview();
  const current = await this.store.access({ action: 'readPreviewAssetLease', leaseId, clock: previewClockSample(), lookup: { kind: 'recover' } });
  if (current && (current.displayDigest !== displayDigest || current.grant.digest !== secretDigest(input.grant) ||
   current.grant.credentialId !== subject.credentialId || current.grant.userId !== subject.userId ||
   current.grant.audience !== subject.audience)) throw expiredPreview();
  const grant = current?.grant ?? await this.grants.resolve('external-' + input.grant, subject, 'render').catch(() => { throw expiredPreview(); });
  if (grant.resourceId !== renderId || grant.workingCopyId !== workingCopyId) throw expiredPreview();
  if (current) await this.checkAssetAccess(grant);
  await retain();
  if (!await this.store.access({ action: 'savePreviewAssetLease', leaseId, clock: previewClockSample(), displayDigest, grant,
   navigationFailed: input.navigationFailed })) throw expiredPreview();
 }

 async read(leaseId: string, grantDigest: string, renderId: string) {
  const lease = await this.store.access({ action: 'readPreviewAssetLease', leaseId, clock: previewClockSample(),
   lookup: { kind: 'read', grantDigest, renderId } });
  if (!lease) throw expiredPreview();
  return lease;
 }

 async checkAsset(leaseId: string, grant: ResourceGrant) {
  const lease = await this.read(leaseId, grant.digest, grant.resourceId);
  if (!lease.opened) throw expiredPreview();
  const authorized = await this.checkAssetAccess(lease.grant);
  if (!(await this.read(leaseId, grant.digest, grant.resourceId)).opened) throw expiredPreview();
  return authorized;
 }

 checkDocument(grant: ResourceGrant) {
  return this.grants.check(grant).catch(() => { throw expiredPreview(); });
 }

 async openDocument(leaseId: string, grant: ResourceGrant) {
  await this.checkDocument(grant);
  if (!await this.store.access({ action: 'openPreviewAssetLease', leaseId, grantDigest: grant.digest, clock: previewClockSample() })) throw expiredPreview();
 }

 private checkAssetAccess(grant: ResourceGrant) {
  return this.grants.checkAccess(grant).catch(() => { throw expiredPreview(); });
 }
}
