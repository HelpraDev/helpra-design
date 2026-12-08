import { z } from 'zod';
import { DesignError } from '../../contracts/design-error.js';
import { isExternalPassword } from './accounts.js';
import type { ExternalGrants } from './grants.js';
import { verifyExternalPassword } from './passwords.js';
import { authorize, forbidden, unavailableTarget } from './policy.js';
import type { ResourceOwners } from './resource-owner.js';
import type { ExternalStore } from './store.js';
import type { ExternalSubjects, Subject } from './subjects.js';
import type { WriteFence } from './write-fence.js';

const confirmation = z.strictObject({ password: z.string().refine(isExternalPassword) });
const purpose = 'design_purge_project';
const proofLifetime = 60_000;

export class ProjectPurgeConfirmation {
  private verifying = false;
  private readonly recentFailures = new Map<string, { count: number; expiresAt: number }>();
  constructor(private readonly store: ExternalStore, private readonly subjects: ExternalSubjects,
    private readonly owners: ResourceOwners, private readonly grants: ExternalGrants, private readonly writes: WriteFence) {}

  async prepare(principal: Subject, projectKey: string, version: number, raw: unknown) {
    const body = confirmation.safeParse(raw);
    if (!body.success) throw new DesignError('invalid_input', 'The current password is required.');
    const { subject } = await this.target(principal, projectKey, version);
    await this.verify(subject, body.data.password);
    return this.writes.run(async () => {
      const { subject: fresh, target } = await this.target(subject, projectKey, version);
      if (!target.trashId) throw unavailableTarget();
      const { token, grant } = this.grants.entry({ subject: fresh, action: purpose, target },
        'purge', target.trashId, String(target.version), proofLifetime);
      await this.grants.save([grant]);
      return { confirmation: 'external-' + token, expiresAt: new Date(grant.expiresAt).toISOString() };
    });
  }

  private async target(principal: Subject, projectKey: string, version: number) {
    const subject = await this.subjects.refresh(principal, 'http');
    if (subject.kind !== 'human') throw forbidden();
    const index = await this.owners.index(subject);
    const target = index.all.find(row => row.lifecycle === 'archived' && row.projectKey === projectKey);
    if (!target) throw unavailableTarget();
    authorize(subject, purpose, target);
    if (target.version !== version) throw new DesignError('source_conflict', 'Project archive changed.');
    return { subject, target };
  }

  private async verify(subject: Subject, password: string) {
    const now = Date.now();
    for (const [userId, value] of this.recentFailures) if (value.expiresAt <= now) this.recentFailures.delete(userId);
    const previous = this.recentFailures.get(subject.userId);
    if (this.verifying || (previous?.count ?? 0) >= 5) throw new DesignError('resource_limit', 'Password confirmation is rate limited.');
    this.verifying = true;
    try {
      const record = await this.store.access({ action: 'readPasswordRecord', userId: subject.userId, epoch: subject.authEpoch });
      if (!await verifyExternalPassword(password, record ?? undefined)) {
        this.recentFailures.set(subject.userId, { count: (previous?.count ?? 0) + 1, expiresAt: now + 15 * 60_000 });
        throw forbidden();
      }
      this.recentFailures.delete(subject.userId);
    } finally { this.verifying = false; }
  }
}
