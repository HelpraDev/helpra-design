import { applyDesignSystemFiles } from '../project/design-system-lifecycle.js';
import { recordSystemUiDependency } from './external/integrations/system-ui-dependency.js';
import { nextGitEventSequence } from './editor-event-writer.js';
import { ExternalGitSync } from './external/git/service.js';
import { isSystemLibraryRoute, systemLibraryHttp } from './external/git/system-library-http.js';
import { randomBytes } from 'node:crypto';
import { uiAssetBase, serveUiPackageAsset } from './external/git/ui-package-assets.js';
import type { dsLifecycleSchemas } from '../contracts/design-system-lifecycle.js';
import type { z } from 'zod';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { DesignError } from '../contracts/design-error.js';
import { gitInitialSourcesPath } from '../contracts/external-integrations.js';
import type { OperationActor } from '../contracts/operations.js';
import type { ProjectWorkspace } from '../project/workspace.js';
import { entryStat } from '../project/paths.js';
import { operatorNetwork, type IntegrationNetwork } from './external/integrations/network.js';
import { GitProfilesHttp, isGitProfileRoute } from './external/integrations/profiles-http.js';
import { serializeGitImport, serializeGitSystemLifecycle } from './external/integrations/import-journal.js';
import { requireResolvedSystemPublication } from './external/integrations/system-publication.js';
import { openLocalGitStore } from './external/store.js';
import { sendAccount } from './external/account-http-input.js';

export class LocalGitHttp {
  private service?: ReturnType<LocalGitHttp['open']>;
  private readonly grants = new Map<string, { id: string; prefix: string; expires: number; key: string }>();
  private readonly listeners = new Set<Parameters<ExternalGitSync['onChange']>[0]>();
  private ready?: Awaited<ReturnType<LocalGitHttp['open']>>;

  constructor(private readonly workspace: ProjectWorkspace, private readonly network?: IntegrationNetwork) {}

  private async open() {
    const store = await openLocalGitStore(this.workspace.workspaceRoot);
    try {
      const network = this.network ?? operatorNetwork();
      const sync = new ExternalGitSync(store, this.workspace, this.workspace.stateDir, false);
      const routes = new GitProfilesHttp(store, network, this.workspace, undefined, sync);
      await routes.recover();
      const copies = new Set((await this.workspace.listWorkingCopies()).map(copy => copy.workingCopyId));
      for (const id of await store.integration({ action: 'listLocalGitProjects' })) {
        if (!copies.has(id)) await store.integration({ action: 'removeLocalGitProject', workingCopyId: id });
      }
      sync.onChange(event => { for (const listener of this.listeners) listener(event); });
      sync.start(network);
      return { store, routes, sync };
    } catch (error) {
      await store.close();
      throw error;
    }
  }

  private current() {
    return this.service ??= this.open().then(service => this.ready = service).catch(error => {
      this.service = undefined;
      throw error;
    });
  }

  async recover(): Promise<void> {
    if (await entryStat(path.join(this.workspace.workspaceRoot, '.git-profiles'))) await this.current();
  }

  async removeProject(workingCopyId: string) {
    await this.recover();
    const service = await this.service;
    return serializeGitImport(this.workspace.workspaceRoot, async () => {
      const result = await this.workspace.removeProject(workingCopyId);
      await service?.store.integration({ action: 'removeLocalGitProject', workingCopyId });
      return result;
    });
  }

  async applySystemFiles(input: Parameters<typeof applyDesignSystemFiles>[1]) {
    await this.recover();
    return serializeGitSystemLifecycle(this.workspace.workspaceRoot, async () => {
      const store = this.ready?.store;
      return applyDesignSystemFiles(this.workspace, input, store && ((id, required) => recordSystemUiDependency(store, this.workspace, id, required)));
    });
  }

  async detachSystemAfter<T>(systemId: string, remove: () => Promise<T>): Promise<T> {
    return this.serializeSystemLifecycle(systemId, async () => {
      const result = await remove();
      await this.ready?.store.integration({ action: 'detachGitSystem', systemId });
      await this.ready?.sync.dropLibrary(systemId);
      return result;
    });
  }

  async serializeSystemLifecycle<T>(systemId: string, run: () => Promise<T>): Promise<T> {
    await this.recover();
    return serializeGitSystemLifecycle(this.workspace.workspaceRoot, async () => {
      // A store still opening can be waiting for this same queue during recovery.
      if (this.ready) await requireResolvedSystemPublication(this.ready.store, systemId);
      return run();
    });
  }

  async handle(request: IncomingMessage, response: ServerResponse, url: URL, actor: OperationActor, create?: (input: z.output<typeof dsLifecycleSchemas.design_create_design_system>) =>
    Promise<{ systemId: string }>, previewOrigin?: () => string): Promise<boolean> {
    const libraries = isSystemLibraryRoute(url.pathname);
    if (!libraries && !isGitProfileRoute(url.pathname)) return false;
    if (actor.kind !== 'human' || !actor.trustedLocal) throw new DesignError('forbidden', 'Local editor access is required.');
    if (request.method === 'GET' && !url.search &&
        (url.pathname.startsWith(gitInitialSourcesPath + '/') || /\/git-(?:auto-)?sync$/u.test(url.pathname)) &&
        !this.service && !await entryStat(path.join(this.workspace.workspaceRoot, '.git-profiles'))) {
      sendAccount(response, null);
      return true;
    }
    const { routes, sync, store } = await this.current();
    const access = { requireCurrent: async () => {}, write: <T>(task: () => Promise<T>) => task(),
      settlePublication: <T>(task: () => Promise<T>) => task() };
    if (libraries && create) await systemLibraryHttp(sync, request, response, url, { ...access,
      system: async id => { this.workspace.designSystemRoot(id); },
      profile: async () => {},
      canCreate: async () => {},
      project: id => store.integration({ action: 'readLocalGitKey', workingCopyId: id }).then(key => key ?? undefined),
      import: input => routes.importSystem({ ...input, kind: 'system' }, access),
      create,
      assets: async (id, source, oid, scope) => {
        if (!('scope' in scope)) throw new DesignError('invalid_input', 'Expected a standalone design system preview.');
        if (!previewOrigin) throw new DesignError('service_unavailable', 'Preview origin is unavailable.');
        const token = randomBytes(32).toString('base64url');
        const prefix = uiAssetBase(source, oid), now = Date.now();
        for (const [key, value] of this.grants) if (value.expires <= now) this.grants.delete(key);
        if (this.grants.size >= 2048) throw new DesignError('resource_limit', 'Preview grant limit reached.');
        const expires = now + 180_000;
        const key = await (await sync.uiLibraries()).pinPreview(id, source, oid, expires);
        this.grants.set(token, { id, prefix, expires, key });
        return previewOrigin() + '/p/' + token + prefix;
      },
    });
    else await routes.handle(request, response, url, access);
    return true;
  }

  async statusSnapshot() { return await this.ready?.sync.statusSnapshot() ?? { seq: nextGitEventSequence(), statuses: [] }; }

  onChange(listener: Parameters<ExternalGitSync['onChange']>[0]): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async previewAssets(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const match = /^\/p\/([A-Za-z0-9_-]{43})(\/preview-assets\/ui-packages\/.+)$/u.exec(request.url ?? '');
    if (!match?.[1] || !match[2]) return false;
    const grant = this.grants.get(match[1]);
    if (!grant || grant.expires <= Date.now() || !match[2].startsWith(grant.prefix)) return false;
    const service = await this.service;
    if (!service) return false;
    return serveUiPackageAsset(request, (source, oid, id, key) => service.sync.uiAsset(source, oid, id, key), response, {
      pathname: match[2], systemId: grant.id, key: grant.key,
      check: async () => { if (grant.expires <= Date.now()) throw new DesignError('missing_reference', 'The preview grant expired.'); },
    });
  }

  async close(): Promise<void> {
    const service = await this.service?.catch(() => undefined);
    await service?.sync.close();
    await service?.store.close();
  }
}
