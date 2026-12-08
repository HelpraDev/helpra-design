import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { DesignError } from '../../../contracts/design-error.js';
import {
  externalIntegrationApi, gitBindingInputSchema, gitIncomingInputSchema, smtpSaveSchema, smtpTestSchema,
} from '../../../contracts/external-integrations.js';
import type { AccountHttpContext } from '../account-http-context.js';
import { accountInput, emptyAccountBody, expectNoQuery, sendAccount, versionHeader } from '../account-http-input.js';
import type { ExternalGitSync } from '../git/service.js';
import type { Subject } from '../subjects.js';
import type { ProjectWorkspace } from '../../../project/workspace.js';
import { GitProfilesHttp, isGitProfileRoute } from './profiles-http.js';
import { GitIntegrations } from './git-service.js';
import { smtpCredentials } from './mail-worker.js';
import { integrationConflict } from './protocol.js';
import type { IntegrationNetwork } from './network.js';
import { sendSmtpTest, verifySmtp } from './smtp.js';

const { smtp } = externalIntegrationApi;
const bindingPath = /^\/api\/external\/admin\/projects\/([^/]+)\/git-binding(?:\/(retry|pull|publish|revision))?$/u;
const missing = () => new DesignError('missing_reference', 'Integration resource unavailable.');

export function isIntegrationRoute(path: string): boolean {
  return isGitProfileRoute(path) || path === smtp || path === smtp + '/test' || bindingPath.test(path);
}

const smtpDeadline = 15_000;

export class ExternalIntegrationHttp {
  private readonly git: GitIntegrations;
  private readonly profiles: GitProfilesHttp;
  private activeRequests = 0;
  constructor(private readonly ctx: AccountHttpContext, private readonly network: IntegrationNetwork, private readonly sync: ExternalGitSync, workspace: ProjectWorkspace) {
    this.git = new GitIntegrations(ctx.store, network);
    this.profiles = new GitProfilesHttp(ctx.store, network, workspace, sync.sources, sync);
  }

  recover(): Promise<void> { return this.profiles.recover(); }

  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const actor = await this.ctx.admin(request);
    if (this.activeRequests >= 4) throw new DesignError('resource_limit', 'Too many integration requests.');
    this.activeRequests++;
    try {
      const bindingRoute = bindingPath.exec(url.pathname);
      const projectKey = z.uuid().safeParse(bindingRoute?.[1]).data;
      if (projectKey) return await this.binding(request, response, url, actor, projectKey, bindingRoute?.[2]);
      if (url.pathname === smtp || url.pathname === smtp + '/test') return await this.smtp(request, response, url, actor);
      if (!isGitProfileRoute(url.pathname)) throw missing();
      await this.profiles.handle(request, response, url, {
        actor: { userId: actor.userId, name: actor.name },
        requireCurrent: () => this.ctx.requireCurrent(actor, true),
        write: task => this.ctx.write(actor, task, true),
        settlePublication: task => this.ctx.writes.completePublication(task),
      });
    } finally { this.activeRequests--; }
  }

  private async binding(request: IncomingMessage, response: ServerResponse, url: URL, actor: Subject, projectKey: string, action?: string) {
    expectNoQuery(url);
    const { store } = this.ctx;
    const current = await store.integration({ action: 'readBinding', projectKey });
    if (!current) throw missing();
    if (request.method === 'GET') {
      if (action === 'revision') {
        const contentRevision = await this.sync.currentRevision(projectKey, current.version);
        await this.ctx.requireCurrent(actor, true);
        return sendAccount(response, { contentRevision });
      }
      if (action) throw missing();
      await this.ctx.requireCurrent(actor, true);
      return sendAccount(response, current);
    }
    const version = versionHeader(request);
    if (current.version !== version) throw integrationConflict();
    if (action === 'retry' || action === 'pull' || action === 'publish') {
      if (request.method !== 'POST') throw missing();
      const input = await accountInput(request, action === 'retry' ? emptyAccountBody : gitIncomingInputSchema);
      const expectedRevision = z.object({ expectedRevision: z.string() }).safeParse(input).data?.expectedRevision;
      await this.sync.action(action, projectKey, version, actor, task => this.ctx.write(actor, task, true), expectedRevision);
      await this.ctx.requireCurrent(actor, true);
      return sendAccount(response, await store.integration({ action: 'readBinding', projectKey }));
    }
    if (action) throw missing();
    if (request.method === 'DELETE') {
      await accountInput(request, emptyAccountBody);
      const saved = await this.ctx.write(actor, () => store.integration({ action: 'removeBinding', projectKey, version }), true);
      if (!saved) throw integrationConflict();
      this.sync.changed(projectKey);
      await this.sync.publishStatus('project', projectKey);
      return sendAccount(response, saved);
    }
    if (request.method !== 'PUT') throw missing();
    const binding = await accountInput(request, gitBindingInputSchema);
    const profile = await this.git.profile(binding.profileId);
    const selected = await this.git.resolveBinding(profile, binding);
    const result = await this.ctx.write(actor, () => store.integration({ action: 'saveBinding', projectKey, version,
      profileVersion: profile.version, ...selected }), true);
    if (result.state === 'missing') throw missing();
    if (result.state === 'busy') throw new DesignError('git_binding_conflict', 'Resolve the source queue before changing the binding.');
    if (result.state === 'overlap') throw new DesignError('git_binding_overlap_conflict', 'A project already uses this directory or an overlapping directory.');
    if (result.state !== 'saved') throw integrationConflict();
    this.sync.changed(projectKey);
    await this.sync.publishStatus('project', projectKey);
    sendAccount(response, result.view);
  }

  private async smtp(request: IncomingMessage, response: ServerResponse, url: URL, actor: Subject) {
    expectNoQuery(url);
    const { store } = this.ctx;
    const view = await store.integration({ action: 'readSmtp' });
    if (url.pathname === smtp && request.method === 'GET') {
      await this.ctx.requireCurrent(actor, true);
      return sendAccount(response, view);
    }
    const version = versionHeader(request);
    if (view.version !== version) throw integrationConflict();
    if (url.pathname === smtp && request.method === 'PUT') {
      const input = await accountInput(request, smtpSaveSchema);
      if (input.enabled) {
        const settings = await smtpCredentials(store, view, input.settings);
        await verifySmtp(this.network, settings, AbortSignal.timeout(smtpDeadline), this.ctx.origin);
      }
      const saved = await this.ctx.write(actor, () => store.integration({ action: 'saveSmtp', version,
        settings: input.enabled ? input.settings : null, now: Date.now() }), true);
      if (!saved) throw integrationConflict();
      return sendAccount(response, saved);
    }
    if (url.pathname !== smtp + '/test' || request.method !== 'POST') throw missing();
    const { recipient, settings: draft } = await accountInput(request, smtpTestSchema);
    const input = draft ?? (view.enabled ? view.settings : null);
    if (!input) throw new DesignError('mail_disabled', 'Configure SMTP before sending a test email.');
    const settings = await smtpCredentials(store, view, input);
    if ((await store.integration({ action: 'readSmtp' })).version !== version) throw integrationConflict();
    await this.ctx.requireCurrent(actor, true);
    await sendSmtpTest(this.network, settings, recipient, AbortSignal.timeout(smtpDeadline), this.ctx.origin);
    sendAccount(response, null);
  }
}
