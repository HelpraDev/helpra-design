import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { DesignError } from '../../contracts/design-error.js';
import { roleFields } from '../../contracts/external-account.js';
import { roleIdSchema } from '../../contracts/external-access.js';
import { sendJson } from '../http-json.js';
import { forbidden, unavailableTarget } from './policy.js';
import { versionHeader as requireVersion } from './account-http-input.js';
export { versionHeader as requireVersion } from './account-http-input.js';
import { header, readAuthJson } from './request.js';
import type { ExternalStore } from './store.js';
import type { ExternalSubjects, Subject } from './subjects.js';
import type { WriteFence } from './write-fence.js';

const base = '/api/external/admin/roles';
const newRole = z.strictObject({ roleId: roleIdSchema, ...roleFields });
const updateRole = z.strictObject(roleFields);
const memberInput = z.strictObject({ overrideRole: roleIdSchema.nullable() });

function disconnected(request: IncomingMessage, response: ServerResponse): boolean {
  // Reading a complete body may destroy IncomingMessage while its response is still writable.
  return (!request.complete && request.destroyed) || request.socket.destroyed || response.destroyed || response.writableEnded;
}

export class ExternalAdmin {
  constructor(private readonly store: ExternalStore, private readonly subjects: ExternalSubjects, private readonly writes: WriteFence) {}
  private async requireAdmin(principal: Subject): Promise<void> {
    const subject = await this.subjects.refresh(principal, 'http');
    if (subject.kind !== 'human' || subject.globalRole !== 'Admin') throw forbidden();
  }

  async handle(request: IncomingMessage, response: ServerResponse, pathname: string, subject: Subject): Promise<void> {
    await this.requireAdmin(subject);
    if (pathname === base && request.method === 'GET') {
      const roles = await this.roles();
      await this.requireAdmin(subject);
      sendJson(response, 200, { ok: true, data: roles });
      return;
    }
    const member = /^\/api\/external\/admin\/projects\/([a-fA-F0-9-]{36})\/members\/([a-fA-F0-9-]{36})$/.exec(pathname);
    if (member?.[1] && member[2] && z.uuid().safeParse(member[1]).success && z.uuid().safeParse(member[2]).success) {
      return this.membership(request, response, subject, member[1], member[2]);
    }
    const roleId = pathname.startsWith(base + '/') ? roleIdSchema.safeParse(pathname.slice(base.length + 1)).data : undefined;
    if (!(pathname === base && request.method === 'POST') && !(roleId && ['PATCH', 'DELETE'].includes(request.method ?? ''))) throw unavailableTarget();
    const body = request.method === 'DELETE' ? undefined : await readAuthJson(request);
    const saved = await this.writes.run(async () => {
      await this.requireAdmin(subject);
      if (!roleId) {
        const value = newRole.safeParse(body);
        if (!value.success) throw invalid();
        if (value.data.roleId === 'admin') throw forbidden();
        return this.store.access({ action: 'saveRole', ...value.data, version: null, now: Date.now(), actorId: subject.userId });
      }
      if (roleId === 'admin') throw forbidden();
      const version = requireVersion(request);
      if (request.method === 'DELETE') return this.store.access({ action: 'deleteRole', roleId, version, actorId: subject.userId });
      const value = updateRole.safeParse(body);
      if (!value.success) throw invalid();
      return this.store.access({ action: 'saveRole', roleId, ...value.data, version, now: Date.now(), actorId: subject.userId });
    });
    if (!saved) throw new DesignError('role_conflict', 'Role changed, is a protected template, or is in use.');
    sendJson(response, roleId ? 200 : 201, { ok: true, data: await this.roles() });
  }

  private async roles() {
    const { roles, adminCount } = await this.store.access({ action: 'listRoles' });
    return { adminCount, roles: roles.map(role => ({
      ...role, createdAt: new Date(role.createdAt).toISOString(), updatedAt: new Date(role.updatedAt).toISOString(),
    })) };
  }

  private async membership(request: IncomingMessage, response: ServerResponse, subject: Subject, projectKey: string, userId: string) {
    if (request.method !== 'PUT' && request.method !== 'DELETE') throw unavailableTarget();
    const value = request.method === 'PUT' ? memberInput.safeParse(await readAuthJson(request)) : undefined;
    if (value && !value.success) throw invalid();
    if (disconnected(request, response)) return;
    const updated = await this.writes.run(async () => {
      await this.requireAdmin(subject);
      if (disconnected(request, response)) return;
      if (value?.success) {
        const absent = header(request, 'if-none-match') === '*';
        if (absent && header(request, 'if-match') !== undefined) throw invalid();
        return this.store.access({ action: 'setMembership', projectKey, userId, actorId: subject.userId, overrideRole: value.data.overrideRole,
          expectedVersion: absent ? null : requireVersion(request) });
      }
      return this.store.access({ action: 'removeMembership', projectKey, userId, actorId: subject.userId, expectedVersion: requireVersion(request) });
    });
    if (updated === undefined || disconnected(request, response)) return;
    if (updated === 'missing_reference') throw unavailableTarget();
    if (updated === null) throw membershipConflict();
    sendJson(response, 200, { ok: true, data: updated });
  }
}

function invalid() { return new DesignError('invalid_input', 'Invalid administration input.'); }
function membershipConflict() { return new DesignError('membership_conflict', 'Membership changed or cannot be assigned.'); }
