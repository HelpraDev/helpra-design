import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { DesignError } from '../../../contracts/design-error.js';
import { idSchema } from '../../../contracts/common.schemas.js';
import { dsLifecycleSchemas } from '../../../contracts/design-system-lifecycle.js';
import { absentGitBranch, gitImportSchema, gitSourceSchema, uiLibrarySelectionSchema, type UiLibrarySelection } from '../../../contracts/external-integrations.js';
import { systemSchema } from '../../../contracts/system.js';
import { systemsPath, uiLibraryErrors, uiLibrarySubdirSchema, uiPackageNameSchema } from '../../../contracts/system-ui-library.js';
import { hashBytes } from '../../../project/paths.js';
import type { ProjectWorkspace } from '../../../project/workspace.js';
import { readDesignSystem } from '../../../project/design-system-transaction.js';
import { readAuthJson } from '../request.js';
import { expectNoQuery, sendAccount } from '../account-http-input.js';
import { serializeGitSystemLifecycle } from '../integrations/import-journal.js';
import type { GitRequestAccess } from '../integrations/profiles-http.js';
import { integrationConflict } from '../integrations/protocol.js';
import { scopedGitTree } from './commit-object.js';
import type { RemoteRef } from './remote-ref.js';
import { recoverUiBindingEdit } from './ui-binding-edit.js';
import { importRequiresLibrary, type PrepareUiSeed } from './ui-library.js';
import type { ExternalGitSync } from './service.js';

const subpath = /^\/api\/systems\/([A-Za-z0-9][A-Za-z0-9_.:%-]{0,199})\/(ui-library(?:\/(?:git|sync))?|git-sync)$/u;
const projectPath = /^\/api\/(working-copies|external\/projects)\/([A-Za-z0-9][A-Za-z0-9_.:%-]{0,199})\/git-auto-sync$/u;
const inspectPath = systemsPath + '/inspect-source';
const gitCreate = gitImportSchema.options[1].omit({ kind: true });
const localCreate = dsLifecycleSchemas.design_create_design_system.extend({
  uiLibrary: uiLibrarySelectionSchema.optional(), requestId: z.uuid().optional(),
}).refine(({ slug, requestId }) => slug === undefined || requestId === undefined, 'Choose either a slug or a request ID.');
type Create = z.output<typeof dsLifecycleSchemas.design_create_design_system>;
const version = z.number().int().nonnegative();
const editSchema = z.union([
  z.strictObject({ expectedVersion: version, uiLibrary: uiLibrarySelectionSchema }),
  ...uiLibrarySelectionSchema.options.map(choice => choice.extend({ expectedVersion: version })),
]);
const unlinkSchema = z.strictObject({ expectedVersion: version });
const parse = <T>(schema: z.ZodType<T>, raw: unknown): T => {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  const nested = raw && typeof raw === 'object' && 'uiLibrary' in raw ? raw.uiLibrary : raw;
  const invalidLibraryDir = nested && typeof nested === 'object' && 'subdir' in nested && nested.subdir !== undefined &&
    !uiLibrarySubdirSchema.safeParse(nested.subdir).success;
  if (invalidLibraryDir || result.error.issues.some(issue => issue.path.includes('subdir'))) {
    throw new DesignError(uiLibraryErrors.invalidSubdir, 'Invalid UI library directory.');
  }
  throw new DesignError('invalid_input', 'Invalid design system request.');
};
const missing = () => new DesignError('missing_reference', 'The design system or Git source is unavailable.');
export function isSystemLibraryRoute(pathname: string): boolean {
  return pathname === inspectPath || pathname === systemsPath || subpath.test(pathname) || projectPath.test(pathname);
}

type RequestAccess = GitRequestAccess & {
  system(id: string, write: boolean): Promise<void>;
  profile(id: string): Promise<void>;
  canCreate(): Promise<void>;
  project(id: string, byCopy: boolean): Promise<string | undefined>;
  create(input: Create): Promise<{ systemId: string }>;
  assets?(id: string, source: string, oid: string, scope: AssetScope): Promise<string>;
  import(input: z.output<typeof gitCreate>): Promise<unknown>;
};

const assetScopeSchema = z.union([z.strictObject({ scope: z.literal('system') }),
  z.strictObject({ projectKey: z.uuid(), aclVersion: z.coerce.number().int().positive() })]);
type AssetScope = z.infer<typeof assetScopeSchema>;

function systemCatalogEntry({ systemId, name, available, lastOpenedAt, connectedProjects }:
  (Awaited<ReturnType<ProjectWorkspace['listDesignSystems']>>)[number]) {
  return { systemId, name, available, lastOpenedAt, connectedProjects };
}

export async function systemLibraryHttp(sync: ExternalGitSync, request: IncomingMessage, response: ServerResponse, url: URL, access: RequestAccess) {
  const grantRequest = request.method === 'GET' && subpath.exec(url.pathname)?.[2] === 'ui-library' && url.searchParams.size;
  const scope = grantRequest ? parse(assetScopeSchema, Object.fromEntries(url.searchParams)) : undefined;
  if (!scope) expectNoQuery(url);
  const libs = await sync.uiLibraries();
  const read = () => readAuthJson(request, url.pathname === systemsPath && request.method === 'POST' ? 128 * 1024 : undefined);
  if (request.method === 'POST' && url.pathname === inspectPath) {
    const raw = await read();
    const options = parse(z.union([gitSourceSchema.transform(source => ({ source, uiSubdir: undefined, packageOnly: undefined, packageName: undefined })),
      z.strictObject({ source: gitSourceSchema, uiSubdir: uiLibrarySubdirSchema.optional(),
        packageOnly: z.literal(true).optional(), packageName: uiPackageNameSchema.optional() })]), raw);
    const selected = options.source;
    await access.profile(selected.profileId);
    const profile = await libs.integrations.profile(selected.profileId);
    const signal = AbortSignal.timeout(30_000);
    const repo = await libs.integrations.verifyReadableDestination(profile, selected, signal);
    const binding = { ...selected, repositoryPath: repo.path };
    const head = await libs.remote.useSource(profile, binding, absentGitBranch, signal, remote => remote.checkHead());
    const oid = head ?? absentGitBranch;
    const inspect = async (remote: RemoteRef, scratch: string) => {
      const tree = oid === absentGitBranch ? new Map() : await remote.tree(oid);
      const context = { source: binding, profile, remote, oid: oid === absentGitBranch ? null : oid, tree };
      if (options.packageOnly) return libs.inspectPackage(context, parse(uiLibrarySubdirSchema, binding.subdir), scratch, options.packageName);
      const descriptor = scopedGitTree(tree, binding.subdir).get('system.json');
      const system = descriptor && descriptor.size <= 256 * 1024
        ? parse(systemSchema, JSON.parse((await remote.blob(descriptor)).toString('utf8'))) : undefined;
      return libs.inspect(system?.uiLibrary, context, scratch, { systemName: system?.name, systemId: system?.id, uiSubdir: options.uiSubdir });
    };
    const data = oid === absentGitBranch ? await libs.remote.useSource(profile, binding, oid, signal, inspect)
      : await libs.remote.useSnapshot(profile, binding, oid, signal, inspect, undefined, true);
    return sendAccount(response, data);
  }
  if (request.method === 'POST' && url.pathname === systemsPath) {
    const raw = await read();
    await access.canCreate();
    if (raw && typeof raw === 'object' && 'source' in raw) {
      const input = parse(gitCreate, raw);
      libs.assertMode(input.uiLibrary);
      await access.profile(input.source.profileId);
      if (input.uiLibrary?.mode === 'git_ui_package') await access.profile(input.uiLibrary.profileId);
      return sendAccount(response, await access.import(input), 201);
    }
    const { uiLibrary, requestId, ...input } = parse(localCreate, raw);
    libs.assertMode(uiLibrary);
    if (uiLibrary?.mode === 'git_ui_package') await access.profile(uiLibrary.profileId);
    if (uiLibrary?.mode === 'in_same_repo') throw new DesignError(uiLibraryErrors.invalidSubdir, 'The design system has no Git source.');
    if (!uiLibrary || uiLibrary.mode === 'none') return sendAccount(response, await access.create(input), 201);
    const actorId = access.actor?.userId;
    const identity = uiLibrary.mode === 'git_ui_package' && (requestId ? [actorId, requestId] :
      uiLibrary.initializeIfEmpty && [input, uiLibrary, actorId]);
    const slug = input.slug ?? 'system-' + (identity ? hashBytes(JSON.stringify(identity)).slice(7, 39) : crypto.randomUUID());
    await serializeGitSystemLifecycle(libs.workspace.workspaceRoot, async () => {
      await access.canCreate();
      const authorizeSeed = async (profileId: string) => {
        await access.canCreate();
        await access.profile(profileId);
      };
      const completeGitCreation = async () => {
        await libs.seedJournal.recover(slug, authorizeSeed, access.write);
        const item = (await libs.workspace.listDesignSystems()).find(entry => entry.systemId === slug);
        if (!item) return;
        const { revision: contentRevision } = await readDesignSystem(libs.workspace, slug);
        return { ...systemCatalogEntry(item), contentRevision };
      };
      if (uiLibrary.mode === 'git_ui_package' && await libs.seedJournal.matchesCreation({ ...input, slug }, uiLibrary, actorId, requestId)) {
        const created = await completeGitCreation();
        if (created) return sendAccount(response, created, 201);
      }
      const reserve: PrepareUiSeed = (seed, prepared, remote) => access.write(async () => {
        await access.canCreate();
        await access.profile(seed.source.profileId);
        if (uiLibrary.mode !== 'git_ui_package') throw integrationConflict();
        await libs.seedJournal.prepareCreation({ ...input, slug }, uiLibrary, seed, prepared, remote, actorId, requestId);
        return { started: () => access.write(async () => { await authorizeSeed(seed.source.profileId); await libs.seedJournal.started(slug); }),
          rejected: () => access.write(() => libs.seedJournal.reject(slug)) };
      });
      const prepared = await libs.prepare(slug, undefined, uiLibrary, access.actor?.name ?? 'Helpra Design', true, undefined, true, reserve);
      try {
        if (uiLibrary.mode === 'git_ui_package') {
          if (!prepared.initialCommitOid) await access.write(async () => {
            await authorizeSeed(uiLibrary.profileId);
            await libs.seedJournal.prepareReadyCreation({ ...input, slug }, uiLibrary, prepared, actorId, requestId);
          });
          const created = await completeGitCreation();
          if (!created) throw missing();
          return sendAccount(response, created, 201);
        }
        const result = await access.create({ ...input, slug });
        await access.write(() => libs.edit(result.systemId, 0, prepared));
        sendAccount(response, result, 201);
      } finally { await prepared.releaseSnapshot?.(); }
    });
    return;
  }
  const project = projectPath.exec(url.pathname);
  if (project?.[2]) {
    const selector = parse(idSchema, decodeURIComponent(project[2]));
    const byCopy = project[1] === 'working-copies';
    const id = await access.project(selector, byCopy);
    if (!id && request.method === 'GET') return sendAccount(response, null);
    if (!id) throw missing();
    if (request.method !== 'GET' && request.method !== 'POST') throw missing();
    const outcome = request.method === 'POST'
      ? await sync.refresh('project', id, parse(unlinkSchema, await read()).expectedVersion, async profileId => {
        await access.profile(profileId);
        if (await access.project(selector, byCopy) !== id) throw missing();
      }) : undefined;
    const view = await libs.store.integration({ action: 'readAutoSync', kind: 'project', targetId: id });
    return sendAccount(response, view && { ...view, outcome });
  }
  const item = subpath.exec(url.pathname);
  if (!item?.[1]) throw missing();
  const systemId = parse(idSchema, decodeURIComponent(item[1]));
  const action = item[2];
  await access.system(systemId, request.method !== 'GET');
  if (request.method === 'GET' && action === 'ui-library') {
    const view = await libs.read(systemId);
    const oid = view.distAvailable && libs.currentAssetOid(systemId);
    const previewBase = scope && oid && view.sourceId ? await access.assets?.(systemId, view.sourceId, oid, scope) : undefined;
    return sendAccount(response, { ...view, previewBase });
  }
  if (request.method === 'GET' && action === 'git-sync') {
    return sendAccount(response, await libs.store.integration({ action: 'readAutoSync', kind: 'system', targetId: systemId }));
  }
  if (request.method === 'POST' && (action === 'ui-library/sync' || action === 'git-sync')) {
    const { mode } = await libs.read(systemId);
    const outcome = await sync.refresh(action === 'ui-library/sync' && mode === 'git_ui_package' ? 'ui' : 'system', systemId,
      parse(unlinkSchema, await read()).expectedVersion, async profileId => {
        await access.system(systemId, true);
        await access.profile(profileId);
      });
    if (action === 'ui-library/sync') return sendAccount(response, { ...await libs.read(systemId), syncOutcome: outcome });
    const view = await libs.store.integration({ action: 'readAutoSync', kind: 'system', targetId: systemId });
    return sendAccount(response, view && { ...view, outcome });
  }
  const deleting = request.method === 'DELETE';
  if ((action !== 'ui-library' && action !== 'ui-library/git') || !deleting && request.method !== 'PUT') throw missing();
  const body = await read();
  const raw = action === 'ui-library/git' && !deleting && body && typeof body === 'object' && !Array.isArray(body) &&
    !('mode' in body) && !('uiLibrary' in body) ? { ...body, mode: 'git_ui_package' } : body;
  const input = deleting ? { ...parse(unlinkSchema, raw), uiLibrary: { mode: 'none' as const } } : parse(editSchema, raw);
  const { expectedVersion, ...flat } = input;
  const selection: UiLibrarySelection = 'uiLibrary' in flat ? flat.uiLibrary : flat;
  libs.assertMode(selection);
  if (action === 'ui-library/git' && !deleting && selection.mode !== 'git_ui_package') throw missing();
  if (selection.mode === 'git_ui_package') await access.profile(selection.profileId);
  await serializeGitSystemLifecycle(libs.workspace.workspaceRoot, async () => {
    await access.system(systemId, true);
    const binding = selection.mode === 'in_same_repo'
      ? (await libs.store.integration({ action: 'readSystemGitBinding', systemId }))?.source : undefined;
    if (binding) await access.profile(binding.profileId);
    await access.write(() => recoverUiBindingEdit(libs, systemId));
    await libs.seedJournal.recover(systemId, async profileId => {
      await access.system(systemId, true);
      await access.profile(profileId);
    }, access.write);
    const current = await libs.read(systemId);
    if (current.version !== expectedVersion) throw integrationConflict();
    const { system } = await readDesignSystem(libs.workspace, systemId);
    if (selection.mode === 'none' && importRequiresLibrary(system.uiLibrary)) throw new DesignError(uiLibraryErrors.unlinkRequired, 'Replace the required library before unlinking it.');
    const run = async (prepared: Awaited<ReturnType<typeof libs.prepare>>) => {
      try {
        await access.write(async () => {
          await access.system(systemId, true);
          if (prepared.binding) await access.profile(prepared.binding.profileId);
          if (binding) await access.profile(binding.profileId);
          if ((await libs.read(systemId)).version !== expectedVersion) throw integrationConflict();
          await libs.edit(systemId, expectedVersion, prepared);
        });
        if (prepared.initialCommitOid) await libs.seedJournal.clear(systemId);
        await sync.publishStatus('ui', systemId);
        return { ...await libs.read(systemId), initialized: prepared.initialized, initialCommitOid: prepared.initialCommitOid };
      } finally { await prepared.releaseSnapshot?.(); }
    };
    const author = access.actor?.name ?? 'Helpra Design';
    const reserve: PrepareUiSeed = async (seed, prepared, remote) => access.write(async () => {
      await access.system(systemId, true);
      await access.profile(seed.source.profileId);
      if ((await libs.read(systemId)).version !== expectedVersion) throw integrationConflict();
      await libs.seedJournal.prepare(systemId, expectedVersion, seed, prepared, remote, access.actor?.userId);
      return { started: () => access.write(async () => {
        await access.system(systemId, true);
        await access.profile(seed.source.profileId);
        if ((await libs.read(systemId)).version !== expectedVersion) throw integrationConflict();
        await libs.seedJournal.started(systemId);
      }), rejected: () => access.write(() => libs.seedJournal.reject(systemId)) };
    });
    if (selection.mode !== 'in_same_repo') {
      const reference = deleting && system.uiLibrary ? { ...system.uiLibrary, required: false } : system.uiLibrary;
      return sendAccount(response, await run(deleting ? { initialized: false } : await libs.prepare(systemId, reference, selection, author, current.mode === 'none', undefined, false, reserve)));
    }
    if (!binding) throw new DesignError(uiLibraryErrors.invalidSubdir, 'The design system has no Git source.');
    const updated = await sync.flights.run(binding, async () => {
      const profile = await libs.integrations.profile(binding.profileId);
      const signal = AbortSignal.timeout(60_000);
      const { oid } = await libs.integrations.resolveSource(profile, binding, signal);
      return libs.remote.useSnapshot(profile, binding, oid, signal, async remote => run(await libs.prepare(systemId, system.uiLibrary,
        selection, author, current.mode === 'none', { source: binding, profile, remote, oid, tree: await remote.tree(oid) }, false, reserve)));
    });
    sendAccount(response, updated);
  });
}
