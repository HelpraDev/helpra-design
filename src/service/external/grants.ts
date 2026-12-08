import { createHmac, randomBytes } from 'node:crypto';
import type { OperationName } from '../../contracts/operations.js';
import { DesignError } from '../../contracts/design-error.js';
import { equal } from '../security.js';
import { previewDocumentLifetimeMs, previewGrantExpired } from '../../contracts/preview-lease.js';
import { authorize, unavailableTarget } from './policy.js';
import type { ProjectTarget, ResourceGrant } from './project-protocol.js';
import { isOperationName, type ResourceOwners } from './resource-owner.js';
import { secretDigest } from './sessions.js';
import type { ExternalStore } from './store.js';
import type { ExternalSubjects, Subject } from './subjects.js';
import { continuousPreviewClock, previewClockSample, type PreviewClockSample } from './preview-lease-clock.js';
import { isPreviewGrant } from './preview-grant-store.js';

const prefix = 'external-';
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const stagedLifetime = 30 * 60_000;
const resourceLifetime = 15 * 60_000;
type GrantKind = ResourceGrant['kind'];
export type IssuedPreviewGrant = ResourceGrant & { previewIssued: PreviewClockSample };
export interface GrantScope { subject: Subject; target?: ProjectTarget; action: OperationName; systemId?: string }

export class ExternalGrants {
  constructor(private readonly store: ExternalStore, private readonly subjects: ExternalSubjects, private readonly owners: ResourceOwners) {}

  entry(scope: GrantScope, kind: GrantKind, resourceId: string, revision: string, lifetime: number, token = randomBytes(32).toString('base64url')) {
    const { subject, target } = scope;
    const grant: ResourceGrant = {
      digest: secretDigest(token), userId: subject.userId, credentialId: subject.credentialId, credentialKind: subject.credentialKind,
      audience: subject.audience, authEpoch: subject.authEpoch,
      projectKey: target?.projectKey ?? null, workingCopyId: target?.workingCopyId ?? null, aclVersion: target?.aclVersion ?? null,
      visibilityVersion: target?.visibilityVersion ?? null,
      kind, resourceId, revision, operation: scope.action, systemId: scope.systemId ?? null, expiresAt: Date.now() + lifetime,
    };
    return { token, grant };
  }

  async save(grants: ResourceGrant[]): Promise<void> {
    if (grants.length && !await this.store.access({ action: 'saveGrants', grants, clock: previewClockSample() })) throw unavailableTarget();
  }

  async activePreviewIds(): Promise<ReadonlySet<string>> {
    return new Set(await this.store.access({ action: 'activePreviewIds', clock: previewClockSample() }));
  }

  preview(scope: GrantScope, kind: 'render' | 'system' | 'capture-preview', resource: string, revision: string) {
    const previewIssued = previewClockSample();
    const { token, grant } = this.entry(scope, kind, resource, revision, previewDocumentLifetimeMs);
    return { token, grant: { ...grant, previewIssued, expiresAt: previewIssued.wall + previewDocumentLifetimeMs } };
  }

  resource(scope: GrantScope, id: string, revision: string, kind: 'resource' | 'download' | 'export-job' = 'resource', lifetime = resourceLifetime) {
    const token = this.derive(scope, kind, id);
    const issued = this.entry(scope, kind, id, revision, lifetime, token);
    const publicId = prefix + token;
    return { ...issued, ref: { id: publicId, url: `/api/resources/${publicId}` } };
  }

  staged(scope: GrantScope, attachmentId: string): ResourceGrant {
    return this.entry(scope, 'staged-attachment', attachmentId, '', stagedLifetime, this.derive(scope, 'staged-attachment', attachmentId, true)).grant;
  }

  async requireStaged(scope: GrantScope, ids: readonly string[]): Promise<void> {
    const now = Date.now();
    const missing: string[] = [];
    for (const id of new Set(ids)) {
      const read = (portableUpload: boolean) => this.store.access({ action: 'readGrant',
        digest: secretDigest(this.derive(scope, 'staged-attachment', id, portableUpload)), now });
      // The user staged these bytes under the same project ACL. A topology
      // update revokes resource links without discarding their draft uploads.
      const grant = await read(true) ?? await read(false);
      if (grant?.kind === 'staged-attachment' && grant.resourceId === id) continue;
      if (scope.action !== 'design_reply_comment') throw unavailableTarget();
      missing.push(id);
    }
    if (missing.length) throw new DesignError('missing_reference', 'Staged attachments are unavailable.', { stagedAttachmentIds: missing });
  }

  private derive({ subject, target, action, systemId }: GrantScope, kind: GrantKind, id: string, portableUpload = false): string {
    return createHmac('sha256', Buffer.from(subject.credentialId, 'hex')).update(JSON.stringify(['external grant', subject.userId,
      subject.audience, subject.authEpoch, target?.projectKey, target?.workingCopyId, target?.aclVersion,
      portableUpload ? 'staged-draft' : target?.visibilityVersion, kind,
      kind === 'staged-attachment' ? 'design_upload_review_attachment' : action, systemId, id])).digest('base64url');
  }

  displayKey(scope: GrantScope, renderId: string): string {
    return this.derive(scope, 'render', 'display:' + renderId);
  }

  async authorizeDisplay(subject: Subject, workingCopyId: string, renderId: string, key: string): Promise<void> {
    const target = await this.owners.target(subject, { workingCopyId }, 'active');
    authorize(subject, 'design_render', target);
    if (!equal(key, this.displayKey({ subject, target, action: 'design_render' }, renderId))) throw unavailableTarget();
  }

  async lookupPreview(token: string): Promise<ResourceGrant> {
    if (!tokenPattern.test(token)) throw unavailableTarget();
    return this.readPreview(secretDigest(token));
  }

  async lookup(token: string, ...kinds: GrantKind[]): Promise<ResourceGrant> {
    return this.lookupAt(token, Date.now(), ...kinds);
  }

  private async lookupAt(token: string, now: number, ...kinds: GrantKind[]): Promise<ResourceGrant> {
    if (!tokenPattern.test(token)) throw unavailableTarget();
    const grant = await this.store.access({ action: 'readGrant', digest: secretDigest(token), now });
    if (!grant || !kinds.includes(grant.kind)) throw unavailableTarget();
    return grant;
  }

  async resolve(id: string, subject: Subject, ...kinds: GrantKind[]): Promise<ResourceGrant> {
    if (!id.startsWith(prefix)) throw unavailableTarget();
    const grant = kinds.every(isPreviewGrant) ? await this.lookupPreview(id.slice(prefix.length)) : await this.lookup(id.slice(prefix.length), ...kinds);
    if (!kinds.includes(grant.kind)) throw unavailableTarget();
    if (grant.userId !== subject.userId || grant.credentialId !== subject.credentialId || grant.audience !== subject.audience) throw unavailableTarget();
    await this.check(grant);
    return grant;
  }

  async check(grant: ResourceGrant) {
    if (isPreviewGrant(grant.kind)) await this.readPreview(grant.digest);
    else if (grant.expiresAt <= Date.now()) throw unavailableTarget();
    return this.checkAccess(grant);
  }

  async checkTransientPreview(grant: IssuedPreviewGrant) {
    const clock = previewClockSample();
    if (!continuousPreviewClock(grant.previewIssued, clock) || grant.previewIssued.uptime + previewDocumentLifetimeMs <= clock.uptime) {
      throw new DesignError(previewGrantExpired, 'Preview read credential expired.');
    }
    return this.checkAccess(grant);
  }

  private async readPreview(digest: string): Promise<ResourceGrant> {
    const grant = await this.store.access({ action: 'readPreviewGrant', digest, clock: previewClockSample() });
    if (!grant || grant === 'expired') throw new DesignError(previewGrantExpired, 'Preview read credential expired.');
    return grant;
  }

  async checkAccess(grant: ResourceGrant) {
    let subject: Subject;
    try { subject = await this.subjects.refresh(grant, grant.audience); }
    catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'unauthorized') throw unavailableTarget();
      throw error;
    }
    if (!isOperationName(grant.operation)) throw unavailableTarget();
    if (grant.systemId) {
      const system = await this.store.access({ action: 'readSystem', systemId: grant.systemId });
      if (!system || system.archiveId) throw unavailableTarget();
    }
    if (!grant.projectKey) {
      if (!grant.systemId && subject.globalRole !== 'Admin') throw unavailableTarget();
      authorize(subject, grant.operation, undefined, grant.systemId ? [] : undefined);
      return;
    }
    if (!grant.workingCopyId) throw unavailableTarget();
    const target = await this.owners.target(subject, { workingCopyId: grant.workingCopyId }, grant.kind === 'purge' ? 'archived' : 'active');
    if (target.projectKey !== grant.projectKey || target.aclVersion !== grant.aclVersion ||
        target.visibilityVersion !== grant.visibilityVersion) throw unavailableTarget();
    if (grant.systemId && grant.resourceId.startsWith('/preview-assets/ui-packages/') &&
        (await this.owners.projectManifest(target.workingCopyId)).designSystemRef?.systemId !== grant.systemId) throw unavailableTarget();
    return authorize(subject, grant.operation, target);
  }
}
