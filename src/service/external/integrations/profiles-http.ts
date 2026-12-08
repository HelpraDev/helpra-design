import type { ExternalGitSync } from '../git/service.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { DesignError } from '../../../contracts/design-error.js';
import {
  externalIntegrationApi, gitFolderQuerySchema, gitImportPath, gitImportSchema, gitInitialActionSchema, gitInitialSourcesPath,
  gitPageNumber, gitSeedResolutionSchema, pendingGitPublicationSchema, gitProfileInputSchema, gitSourceKindSchema,
  repositoryIdSchema, repositoryPathSchema,
} from '../../../contracts/external-integrations.js';
import type { ProjectWorkspace } from '../../../project/workspace.js';
import { accountInput, emptyAccountBody, expectNoQuery, sendAccount, versionHeader } from '../account-http-input.js';
import type { ExternalStore } from '../store.js';
import { sendJson } from '../../http-json.js';
import { GitIntegrations } from './git-service.js';
import { GitSourceImport } from './import-source.js';
import { GitInitialSources } from './initial-source.js';
import { idSchema } from '../../../contracts/common.schemas.js';
import { serializeGitSystemLifecycle, type ImportActor } from './import-journal.js';
import type { SourceIntents } from '../git/source-intents.js';
import type { IntegrationNetwork } from './network.js';
import { integrationConflict } from './protocol.js';
import { recoverSystemGitUnlinks } from './system-unlink.js';
import { recoverPreparedSystemPublications } from './system-publication.js';

const { profiles } = externalIntegrationApi;
const missing = () => new DesignError('missing_reference', 'Integration resource unavailable.');
const usedProfile = () => new DesignError('git_profile_in_use_conflict', 'This Git profile is bound to imported sources.');

export function isGitProfileRoute(path: string): boolean {
  return path === profiles || path.startsWith(profiles + '/');
}

export interface GitRequestAccess {
  actor?: ImportActor;
  requireCurrent(): Promise<void>;
  write<T>(task: () => Promise<T>): Promise<T>;
  settlePublication<T>(task: () => Promise<T>): Promise<T>;
}

function page(url: URL, allowed: string[]) {
  for (const key of url.searchParams.keys()) {
    if (!allowed.includes(key) || url.searchParams.getAll(key).length !== 1) throw new DesignError('invalid_input', 'Invalid Git page.');
  }
  const raw = url.searchParams.get('page') ?? '1';
  const parsed = gitPageNumber.safeParse(Number(raw));
  if (!/^\d+$/u.test(raw) || !parsed.success) throw new DesignError('invalid_input', 'Invalid Git page.');
  return parsed.data;
}

const repoQuery = z.strictObject({ repositoryId: repositoryIdSchema, repositoryPath: repositoryPathSchema });
export class GitProfilesHttp {
  private readonly git: GitIntegrations;
  private readonly imports: GitSourceImport;
  private readonly initial: GitInitialSources;
  private active = 0;

  constructor(private readonly store: ExternalStore, network: IntegrationNetwork, private readonly workspace: ProjectWorkspace, sources?: SourceIntents, private readonly sync?: ExternalGitSync) {
    this.git = new GitIntegrations(store, network);
    this.imports = new GitSourceImport(store, workspace, network, sources, sync && (() => sync.uiLibraries()));
    this.initial = new GitInitialSources(store, workspace, network, sync?.flights);
  }

  async importSystem(input: Extract<z.infer<typeof gitImportSchema>, { kind: 'system' }>, access: GitRequestAccess) {
    const imported = await this.imports.run(input, access, true);
    if ('systemId' in imported) await this.sync?.publishSystemStatus(imported.systemId);
    return imported;
  }

  async recover(): Promise<void> {
    await this.imports.recover();
    await recoverPreparedSystemPublications(this.store, this.workspace.workspaceRoot);
    await recoverSystemGitUnlinks(this.store, this.workspace);
  }

  async handle(request: IncomingMessage, response: ServerResponse, url: URL, access: GitRequestAccess): Promise<void> {
    if (this.active >= 4) throw new DesignError('resource_limit', 'Too many Git requests.');
    this.active++;
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    response.once('close', disconnect);
    if (response.destroyed) disconnect();
    try {
      await this.route(request, response, url, access, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted || request.method !== 'GET') throw error;
    } finally {
      response.removeListener('close', disconnect);
      controller.abort();
      this.active--;
    }
  }

  private async route(request: IncomingMessage, response: ServerResponse, url: URL, access: GitRequestAccess, signal: AbortSignal) {
    const { store } = this;
    if (url.pathname === externalIntegrationApi.publications) {
      expectNoQuery(url);
      if (request.method !== 'GET' && request.method !== 'POST') throw missing();
      await access.requireCurrent();
      response.setTimeout(120_000);
      const libraries = await this.sync?.uiLibraries();
      if (!libraries) throw missing();
      if (request.method === 'GET') {
        const pending = await serializeGitSystemLifecycle(this.workspace.workspaceRoot, async () =>
          [...await this.imports.pendingPublications(), ...await libraries.seedJournal.pendingPublications()]);
        await access.requireCurrent();
        return sendAccount(response, z.array(pendingGitPublicationSchema).parse(pending));
      }
      const decision = await accountInput(request, gitSeedResolutionSchema);
      if (decision.target === 'ui') {
        await serializeGitSystemLifecycle(this.workspace.workspaceRoot, () =>
          libraries.seedJournal.recover(decision.systemId, () => access.requireCurrent(), access.write, decision));
      } else {
        await this.imports.resolvePublication(decision, access);
        if (decision.action === 'reconcile') await libraries.ensureActive(decision.systemId);
      }
      await this.sync?.publishSystemStatus(decision.systemId);
      return sendAccount(response, { action: decision.action });
    }
    if (url.pathname === gitImportPath && request.method === 'POST') {
      expectNoQuery(url);
      const input = await accountInput(request, gitImportSchema);
      // Allow additional idle time to fetch and verify the Git catalog after receiving the input.
      response.setTimeout(180_000);
      const imported = await this.imports.run(input, access);
      if ('systemId' in imported) await this.sync?.publishSystemStatus(imported.systemId);
      else await this.sync?.publishProjectStatus(imported.workingCopyId);
      return sendAccount(response, imported, 201);
    }
    if (url.pathname.startsWith(gitInitialSourcesPath + '/')) {
      expectNoQuery(url);
      const [rawKind, rawId, ...extra] = url.pathname.slice(gitInitialSourcesPath.length + 1).split('/');
      const kind = gitSourceKindSchema.safeParse(rawKind).data;
      const targetId = idSchema.safeParse(rawId?.replace(/%3a/giu, ':')).data;
      if (!kind || !targetId) throw missing();
      const target = { kind, targetId };
      if (kind === 'system' && extra.length === 1 && extra[0] === 'binding') {
        if (request.method === 'GET') {
          const binding = await this.initial.systemBinding(targetId, access);
          await access.requireCurrent();
          return sendAccount(response, binding);
        }
        if (request.method !== 'DELETE') throw missing();
        const version = versionHeader(request);
        await accountInput(request, emptyAccountBody);
        const detached = await this.initial.detachSystem(targetId, version, access);
        await this.sync?.publishSystemStatus(targetId);
        return sendAccount(response, detached);
      }
      if (extra.length) throw missing();
      if (request.method === 'GET') {
        const state = await this.initial.read(target, access.actor);
        await access.requireCurrent();
        return sendAccount(response, state);
      }
      if (request.method !== 'POST') throw missing();
      const action = await accountInput(request, gitInitialActionSchema);
      const result = await this.initial.sync(target, action, access).finally(() => access.requireCurrent());
      return sendAccount(response, result);
    }
    const remainder = url.pathname === profiles ? '' : url.pathname.slice(profiles.length + 1);
    const [rawId, operation, ...rest] = remainder.split('/');
    const id = z.uuid().safeParse(rawId).data;
    if (rest.length || remainder && !id || operation === '') throw missing();
    if (request.method === 'GET') {
      signal.throwIfAborted();
      if (!id) {
        expectNoQuery(url);
        const data = await store.integration({ action: 'listGitProfiles' });
        await access.requireCurrent();
        return sendAccount(response, data);
      }
      const selected = await this.git.profile(id);
      let data;
      if (operation === 'repositories') data = await this.git.repositories(selected, page(url, ['page']), signal);
      else if (operation === 'branches') {
        const number = page(url, ['page', 'repositoryId', 'repositoryPath']);
        const repo = repoQuery.safeParse({ repositoryId: url.searchParams.get('repositoryId'), repositoryPath: url.searchParams.get('repositoryPath') });
        if (!repo.success) throw new DesignError('invalid_input', 'Choose a repository.');
        data = await this.git.branches(selected, repo.data, number, signal);
      } else if (operation === 'folders') {
        const query = gitFolderQuerySchema.safeParse(Object.fromEntries(url.searchParams));
        if (!query.success || url.searchParams.size !== Object.keys(query.data).length) throw new DesignError('invalid_input', 'Invalid Git folder selection.');
        data = await this.git.folders(selected, query.data, signal);
      } else throw missing();
      await this.git.profile(id, selected.version);
      await access.requireCurrent();
      signal.throwIfAborted();
      return sendAccount(response, data);
    }
    expectNoQuery(url);
    const expectedVersion = id ? versionHeader(request) : undefined;
    if (!operation && (id ? request.method === 'PATCH' : request.method === 'POST')) {
      const input = await accountInput(request, gitProfileInputSchema);
      const existing = id && await this.git.profile(id, expectedVersion);
      const verification = await this.git.verifyInput(input, existing || undefined);
      const result = await access.write(() => store.integration({ action: 'saveGitProfile',
        id, expectedVersion, profile: { ...input, ...verification }, now: Date.now() }));
      if (result.state === 'in_use') throw usedProfile();
      if (result.state === 'duplicate') throw new DesignError('git_profile_label_conflict', 'A profile with this label already exists.');
      if (result.state !== 'saved') throw integrationConflict();
      return sendAccount(response, result.profile, id ? 200 : 201);
    }
    if (!id || expectedVersion === undefined) throw missing();
    await accountInput(request, emptyAccountBody);
    if (request.method === 'POST' && operation === 'verify') {
      const result = await this.git.verifySaved(await this.git.profile(id, expectedVersion));
      const updated = await access.write(() => store.integration({ action: 'recordGitVerification',
        id, version: expectedVersion, ...result, now: Date.now() }));
      if (!updated) throw integrationConflict();
      return sendAccount(response, updated);
    }
    if (request.method !== 'DELETE' || operation) throw missing();
    const removed = await access.write(() => store.integration({ action: 'removeGitProfile', id, version: expectedVersion }));
    if (removed.state === 'in_use') {
      const error = usedProfile();
      return sendJson(response, 409, { ok: false, error: { code: error.code, message: error.message,
        details: { projects: removed.projects, systems: removed.systems, total: removed.total } } });
    }
    if (removed.state !== 'saved') throw integrationConflict();
    sendAccount(response, null);
  }

}
