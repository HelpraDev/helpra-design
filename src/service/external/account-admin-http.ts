import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  emailAddressInputSchema, externalAccountApi, invitationRotationRequired, inviteCreateInputSchema,
  personRoleInputSchema, retryInvitationInputSchema,
} from '../../contracts/external-account.js';
import { DesignError } from '../../contracts/design-error.js';
import type { ProjectWorkspace } from '../../project/workspace.js';
import { requireEmail } from './accounts.js';
import type { AccountHttpContext } from './account-http-context.js';
import { accountConflict, accountInput, emptyAccountBody, expectNoQuery, pageQuery, sendAccount, unavailableAccount, versionHeader } from './account-http-input.js';
import { browserSecret } from './csrf.js';
import { verifyEmailUrl } from './email-changes.js';
import { invitationUrl } from './invitations.js';
import type { Subject } from './subjects.js';

const base = externalAccountApi.admin;
const invalidRoles = () => new DesignError('role_conflict', 'The selected role is unavailable.');
const lastAdmin = () => new DesignError('last_admin_conflict', 'The instance needs at least one active Admin.');

export function isAccountAdminRoute(pathname: string): boolean {
  return pathname === base + '/users' || pathname.startsWith(base + '/users/') ||
    pathname === base + '/invitations' || pathname.startsWith(base + '/invitations/') ||
    pathname === base + '/projects' || /^\/api\/external\/admin\/projects\/[^/]+\/(members|candidates)$/.test(pathname);
}

export class ExternalAccountAdmin {
  constructor(private readonly ctx: AccountHttpContext, private readonly workspace: ProjectWorkspace) {}

  private async projectNames<T extends { workingCopyId: string; name: string }>(page: { items: T[]; nextOffset: number | null }) {
    // The portable manifest is the name used by Home and the project header.
    const items = await Promise.all(page.items.map(async item => {
      try { return { ...item, name: (await this.workspace.readManifest(item.workingCopyId)).name }; }
      catch (error) {
        if (error instanceof DesignError && error.code === 'not_registered') return item;
        throw error;
      }
    }));
    return { ...page, items };
  }

  async handle(request: IncomingMessage, response: ServerResponse, url: URL) {
    const actor = await this.ctx.admin(request);
    const { pathname } = url;
    if (request.method === 'GET') {
      const result = await this.read(url);
      await this.ctx.requireCurrent(actor, true);
      return sendAccount(response, result);
    }
    expectNoQuery(url);
    if (pathname === base + '/invitations' || pathname.startsWith(base + '/invitations/')) {
      return this.invitationWrite(request, response, pathname, actor);
    }
    const person = /^\/api\/external\/admin\/users\/([^/]+)(\/recovery)?$/.exec(pathname);
    const userId = z.uuid().safeParse(person?.[1]).data;
    if (!userId) throw unavailableAccount();
    return this.personWrite(request, response, actor, userId, Boolean(person?.[2]));
  }

  private async read(url: URL) {
    const { pathname } = url;
    const { store } = this.ctx;
    if (pathname === base + '/users') return store.account({ action: 'listPeople', offset: pageQuery(url).offset });
    if (pathname === base + '/projects') {
      const selected = url.searchParams.getAll('project');
      const key = z.uuid().optional().safeParse(selected[0]);
      if (selected.length > 1 || !key.success) throw new DesignError('invalid_input', 'Invalid project selection.');
      url.searchParams.delete('project');
      return this.projectNames(await store.account({ action: 'listAccessProjects', offset: pageQuery(url).offset, selectedProject: key.data }));
    }
    if (pathname === base + '/invitations') {
      const [page, transport] = await Promise.all([
        store.account({ action: 'listInvitations', offset: pageQuery(url).offset, now: Date.now() }),
        this.ctx.transportVersion(),
      ]);
      return { ...page, mailEnabled: transport !== null };
    }
    const person = /^\/api\/external\/admin\/users\/([^/]+)\/projects$/.exec(pathname);
    const userId = z.uuid().safeParse(person?.[1]).data;
    if (userId) {
      const rows = await store.account({ action: 'personProjects', userId, offset: pageQuery(url).offset });
      if (!rows) throw unavailableAccount();
      return this.projectNames(rows);
    }
    const project = /^\/api\/external\/admin\/projects\/([^/]+)\/(members|candidates)$/.exec(pathname);
    const projectKey = z.uuid().safeParse(project?.[1]).data;
    if (!projectKey) throw unavailableAccount();
    const rows = project?.[2] === 'members'
      ? await store.account({ action: 'listProjectMembers', projectKey, offset: pageQuery(url).offset })
      : await store.account({ action: 'findCandidates', projectKey, ...pageQuery(url, true) });
    if (!rows) throw unavailableAccount();
    return rows;
  }

  private async invitationWrite(request: IncomingMessage, response: ServerResponse, pathname: string, actor: Subject) {
    const { store, origin, transportVersion } = this.ctx;
    const actorId = actor.userId;
    const token = browserSecret();
    if (pathname === base + '/invitations' && request.method === 'POST') {
      const { email, ...role } = await accountInput(request, inviteCreateInputSchema);
      const normalized = email === null ? null : requireEmail(email);
      const invitation = await this.ctx.write(actor, async () => store.account({ action: 'createInvitation', role, email: normalized,
        actorId, token, origin, mailVersion: normalized ? await transportVersion() : null, now: Date.now() }), true);
      if (!invitation) throw new DesignError('invitation_conflict', 'This email or role is unavailable.');
      return sendAccount(response, { invitation, url: invitationUrl(origin, token) }, 201);
    }
    const path = /^\/api\/external\/admin\/invitations\/([^/]+)(\/(?:rotate|retry))?$/.exec(pathname);
    const id = z.uuid().safeParse(path?.[1]).data;
    if (!id) throw unavailableAccount();
    const version = versionHeader(request);
    const action = path?.[2];
    if (action === '/retry' && request.method === 'POST') {
      const { secret } = await accountInput(request, retryInvitationInputSchema);
      const queued = await this.ctx.write(actor, async () => {
        const mailVersion = await transportVersion();
        if (mailVersion === null) throw new DesignError('invitation_mail_unavailable', 'Invitation mail is unavailable.');
        return store.account({ action: 'retryInvitation', id, version, actorId, token: secret, origin, mailVersion, now: Date.now() });
      }, true);
      if (queued === 'rotation_required') {
        throw new DesignError(invitationRotationRequired, 'The invitation link is unavailable for resending.');
      }
      if (queued !== 'queued') throw accountConflict();
      return sendAccount(response, null);
    }
    if (action === '/rotate' && request.method === 'POST') {
      const { mailRequired } = await accountInput(request, z.strictObject({ mailRequired: z.literal(true).optional() }));
      const invitation = await this.ctx.write(actor, async () => {
        const mailVersion = await transportVersion();
        if (mailRequired && mailVersion === null) throw new DesignError('invitation_mail_unavailable', 'Invitation mail is unavailable.');
        return store.account({ action: 'rotateInvitation', id, version, actorId, token, origin, mailVersion, now: Date.now() });
      }, true);
      if (!invitation) throw accountConflict();
      return sendAccount(response, { invitation, url: invitationUrl(origin, token) });
    }
    await accountInput(request, emptyAccountBody);
    if (action || request.method !== 'DELETE') throw unavailableAccount();
    const revoked = await this.ctx.write(actor, () => store.account({ action: 'revokeInvitation', id, version, actorId, now: Date.now() }), true);
    if (!revoked) throw accountConflict();
    sendAccount(response, null);
  }

  private async personWrite(request: IncomingMessage, response: ServerResponse, actor: Subject, userId: string, recovery: boolean) {
    const { store } = this.ctx;
    const actorId = actor.userId;
    const version = versionHeader(request);
    if (recovery && request.method === 'POST') {
      const input = await accountInput(request, emailAddressInputSchema);
      const email = requireEmail(input.email);
      const token = browserSecret();
      const result = await this.ctx.reauthenticate(response, actor, input.currentPassword, () =>
        this.ctx.write(actor, () => store.account({ action: 'startRecovery', userId, actorId, version, email, token, now: Date.now() }), true));
      if (result === 'last_admin') throw lastAdmin();
      if (result === 'email_unavailable') throw new DesignError('email_conflict', 'This email is unavailable.');
      if (result !== 'saved') throw accountConflict();
      return sendAccount(response, { url: verifyEmailUrl(this.ctx.origin, token) }, 201);
    }
    if (recovery) throw unavailableAccount();
    let result;
    if (request.method === 'PATCH') {
      const role = await accountInput(request, personRoleInputSchema);
      result = await this.ctx.write(actor, () => store.account({ action: 'changePersonRole', userId, actorId, version, role, now: Date.now() }), true);
    } else if (request.method === 'DELETE') {
      await accountInput(request, emptyAccountBody);
      result = await this.ctx.write(actor, () => store.account({ action: 'disablePerson', userId, actorId, version, now: Date.now() }), true);
    } else throw unavailableAccount();
    if (result === 'last_admin') throw lastAdmin();
    if (result === 'role_unavailable') throw invalidRoles();
    if (result !== 'saved') throw accountConflict();
    sendAccount(response, null);
  }
}
