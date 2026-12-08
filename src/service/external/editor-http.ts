import { previewLeaseInputSchema, previewLeasePath, type PreviewLeaseInput } from '../../contracts/preview-lease.js';
import { isSystemLibraryRoute, systemLibraryHttp } from './git/system-library-http.js';
import type { PreviewGrants } from './preview-grants.js';
import type { WriteFence } from './write-fence.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { idSchema, revisionSchema, DesignError, type OperationResult } from '../../contracts/common.js';
import { dsDocPathSchema } from '../../contracts/design-system-themes.js';
import { editorEventPath } from '../../contracts/external-editor-events.js';
import { type ServiceIdentity } from '../../contracts/service.types.js';
import { getDesignSystemDoc, readDesignSystemOverview } from '../../project/design-system-documents.js';
import type { ProjectWorkspace } from '../../project/workspace.js';
import { readSystemReader } from '../../system/reader-bootstrap.js';
import { sendJson } from '../http-json.js';
import { statusFor } from '../results.js';
import { editorTopologyInput, editorTopologyPath } from '../../contracts/editor-topology.js';
import { whileResponseOpen } from '../response-signal.js';
import { requireVersion, type ExternalAdmin } from './admin-http.js';
import type { ExternalBridgeHttp } from './bridge/http.js';
import type { ExternalGitSync } from './git/service.js';
import type { ExternalMcp } from './mcp-http.js';
import type { ExternalOperations } from './operations.js';
import type { ExternalEditorEvents } from './editor-events.js';
import { ExternalCatalog } from './catalog.js';
import { noteExternalHttpFailure } from './http-diagnostics.js';
import { authorize, canUseGitProfiles, projectPermissions, unavailableTarget } from './policy.js';
import type { ProjectPurgeConfirmation } from './project-purge.js';
import { header, readAuthJson } from './request.js';
import type { AccessIndex, ResourceOwners } from './resource-owner.js';
import { operationQuery, readOperationJson, resolveOperationRoute } from './route-policy.js';
import type { ExternalSourceExports } from './source-export.js';
import type { ExternalSubjects, Subject } from './subjects.js';
import type { ExternalStore } from './store.js';
import { WorkBudget } from '../work-budget.js';
import type { ResourceData } from '../../contracts/render.js';
import { approvalCommentPath, type ExternalApprovalComments } from './workflow/approval-comment.js';
import type { ApplicationUpdates } from '../application-update.js';
import { handleApplicationUpdate } from '../application-update-http.js';

interface Ports {
  controlOrigin: string; previewOrigin: string;
  workspace: ProjectWorkspace; subjects: ExternalSubjects; owners: ResourceOwners; operations: ExternalOperations;
  store: ExternalStore;
  events: ExternalEditorEvents; admin: ExternalAdmin; mcp: ExternalMcp; exports: ExternalSourceExports;
  purge: ProjectPurgeConfirmation; git: ExternalGitSync; writes: WriteFence; preview: PreviewGrants;
  bridge: ExternalBridgeHttp;
  approvalComments: ExternalApprovalComments;
  updates?: ApplicationUpdates;
  updateDisplayLease(input: PreviewLeaseInput, subject: Subject): Promise<void>;
  resource(id: string, subject: Subject): Promise<ResourceData>;
}

const catalogPageSize = 24;
const catalogVersion = (index: AccessIndex) => createHash('sha256').update(JSON.stringify(index.visible.map(target => [
  target.workingCopyId, target.aclVersion, target.visibilityVersion, target.permissions,
]))).digest('hex');

export class ExternalEditorHttp {
  private readonly catalog: ExternalCatalog;
  private readonly readers = new WorkBudget(16, 2);
  constructor(private readonly ports: Ports) {
    this.catalog = new ExternalCatalog(ports.workspace, ports.store, ports.owners);
  }

  async handle(request: IncomingMessage, response: ServerResponse, target: string, pathname: string): Promise<void> {
    const { controlOrigin, previewOrigin, operations, subjects, owners } = this.ports;
    const url = new URL(target, controlOrigin);
    if (url.pathname !== pathname) throw unavailableTarget();
    if (target === '/mcp') return this.ports.mcp.handle(request, response, () => readOperationJson(request));
    if (this.ports.bridge.matches(pathname)) return this.ports.bridge.handle(request, response, url);
    const subject = await subjects.authenticate(request, 'http');
    if (request.method === 'POST' && pathname === previewLeasePath && !url.search) {
      const lease = previewLeaseInputSchema.safeParse(await readAuthJson(request, 2048));
      if (!lease.success) throw new DesignError('invalid_input', 'Invalid preview display lease');
      await this.ports.updateDisplayLease(lease.data, subject);
      response.writeHead(204, { 'Cache-Control': 'no-store' }).end();
      return;
    }
    if (await handleApplicationUpdate(target, request.method, response, this.ports.updates,
      subject.kind === 'human' && subject.globalRole === 'Admin', () => readAuthJson(request, 1024))) return;
    if (isSystemLibraryRoute(pathname)) return this.systemLibraries(request, response, url, subject);
    if (request.method === 'GET' && pathname === editorEventPath) return this.ports.events.open(url, response, subject);
    if (request.method === 'GET' && pathname === '/api/editor-target') return this.bootstrap(url, response, subject);
    if (request.method === 'GET' && pathname === '/api/editor-catalog') return this.catalogPage(url, response, subject);
    if (request.method === 'POST' && pathname === editorTopologyPath && !url.search) {
      if (subject.credentialKind !== 'browser') throw unavailableTarget();
      const parsed = editorTopologyInput.safeParse(await readAuthJson(request, 4096));
      if (!parsed.success) throw new DesignError('invalid_input', 'Invalid editor topology request.');
      const { offset, ...input } = parsed.data;
      return whileResponseOpen(response, async signal => {
        const result = await operations.execute('design_get_context', { ...input, detail: 'topology', limit: 200 },
          subject, undefined, signal, offset);
        if (!signal.aborted) reply(response, result);
      });
    }
    const approval = request.method === 'POST' && !url.search && approvalCommentPath.exec(pathname);
    if (approval) {
      const data = await this.ports.approvalComments.materialize(subject, approval[1], approval[2], await readAuthJson(request));
      return sendJson(response, 200, { ok: true, data });
    }
    if (target === '/api/identity' && request.method === 'GET') {
      const names = owners.listOperations(subject, await owners.index(subject));
      return sendJson(response, 200, { ok: true, data: {
        mode: 'external', actor: subject.kind, authMode: 'external_session', previewOrigin, operations: names,
      } });
    }
    if (target === '/api/operations' && request.method === 'GET') {
      return sendJson(response, 200, { ok: true, data: await operations.list(subject) });
    }
    if (pathname.startsWith('/api/external/admin/') && !url.search) return this.ports.admin.handle(request, response, pathname, subject);
    const confirmation = /^\/api\/external\/projects\/([a-f0-9-]{36})\/purge-confirmation$/.exec(pathname);
    if (confirmation?.[1] && request.method === 'POST' && !url.search) {
      const data = await this.ports.purge.prepare(subject, confirmation[1], requireVersion(request), await readAuthJson(request));
      return sendJson(response, 200, { ok: true, data });
    }
    const direct = request.method === 'GET' || request.method === 'HEAD';
    const docs = direct && /^\/api\/design-systems\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,199})\/docs$/.exec(pathname);
    if (docs && docs[1]) return this.documents(url, response, subject, docs[1]);
    const workflowRoute = /^\/api\/external\/projects\/([a-f0-9-]{36})\/(events|trash)(?:\/([a-f0-9-]{36})\/restore)?$/.exec(pathname);
    if (workflowRoute?.[1]) {
      const target = await owners.target(subject, { projectKey: workflowRoute[1] });
      const { workingCopyId } = target;
      if (request.method === 'GET' && !workflowRoute[3]) {
        const name = workflowRoute[2] === 'events' ? 'design_list_project_events' : 'design_list_trash';
        return reply(response, await operations.execute(name, operationQuery(name, url.searchParams, { workingCopyId }), subject));
      }
      if (request.method === 'POST' && workflowRoute[2] === 'trash' && workflowRoute[3] && !url.search) {
        const body = await readAuthJson(request);
        if (!body || typeof body !== 'object' || Array.isArray(body) || 'workingCopyId' in body && body.workingCopyId !== workingCopyId ||
            'trashId' in body && body.trashId !== workflowRoute[3]) throw new DesignError('invalid_input', 'Invalid trash target.');
        return reply(response, await operations.execute('design_restore_entity', { ...body, workingCopyId, trashId: workflowRoute[3] }, subject));
      }
      throw unavailableTarget();
    }
    if (direct && !url.search) {
      const capabilities = /^\/api\/external\/projects\/([a-f0-9-]{36})\/capabilities$/.exec(pathname);
      if (capabilities?.[1]) {
        const project = await owners.target(subject, { projectKey: capabilities[1] });
        return sendJson(response, 200, { ok: true, data: owners.capabilities(subject, project) });
      }
      const sync = /^\/api\/external\/projects\/([a-f0-9-]{36})\/git-sync$/u.exec(pathname);
      if (sync?.[1]) {
        const project = await owners.target(subject, { projectKey: sync[1] });
        if (!projectPermissions(subject, project).includes('canvas.edit')) throw unavailableTarget();
        const data = await this.ports.git.status(project.projectKey);
        const fresh = await subjects.refresh(subject, 'http');
        const current = await owners.target(fresh, { projectKey: project.projectKey });
        if (project.aclVersion !== current.aclVersion || !projectPermissions(fresh, current).includes('canvas.edit')) throw unavailableTarget();
        return sendJson(response, 200, { ok: true, data });
      }
      const resource = /^\/api\/resources\/(external-[A-Za-z0-9_-]{43})$/.exec(pathname);
      if (resource?.[1]) return sendResource(request, response, await this.ports.resource(resource[1], subject));
      const exportRoute = /^\/api\/source-exports\/(export-[a-f0-9]{64})\/(external-[A-Za-z0-9_-]{43})$/.exec(pathname);
      if (exportRoute?.[1] && exportRoute[2]) return this.ports.exports.download(request, response, exportRoute[1], exportRoute[2], subject);
    }
    const operation = await resolveOperationRoute(request, url);
    if (!operation) throw unavailableTarget();
    const proof = operation.name === 'design_purge_project' ? header(request, 'x-helpra-confirmation') : undefined;
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    response.once('close', disconnect);
    if (response.destroyed) controller.abort();
    try {
      const result = await operations.execute(operation.name, operation.input, subject, proof, controller.signal);
      if (!controller.signal.aborted) reply(response, result);
    } finally { response.off('close', disconnect); }
  }

  private async systemLibraries(request: IncomingMessage, response: ServerResponse, url: URL, subject: Subject) {
    const { subjects, owners, operations, git, writes, preview } = this.ports;
    const current = () => subjects.refresh(subject, 'http');
    if (subject.kind !== 'human') throw unavailableTarget();
    const canCreateSystem = async () => {
      const fresh = await current();
      authorize(fresh, 'design_create_design_system', undefined, (await owners.index(fresh)).permissions);
    };
    const canUseProfile = async () => {
      if (!canUseGitProfiles(await current())) throw new DesignError('forbidden', 'Git profile access is required.');
    };
    const canImportSystem = async () => {
      await canCreateSystem();
      await canUseProfile();
    };
    const access = {
      actor: { userId: subject.userId, name: subject.name },
      requireCurrent: async () => { await current(); },
      write: <T>(task: () => Promise<T>) => writes.run(async () => { await current(); return task(); }),
      settlePublication: <T>(task: () => Promise<T>) => writes.completePublication(task),
    };
    return systemLibraryHttp(git, request, response, url, { ...access,
      system: async (id, write) => {
        const fresh = await current();
        if (write) await owners.authorizeSystemEdit(fresh, id);
        else await owners.systemTargets(fresh, undefined, id, 'design_browse_design_system');
      },
      canCreate: canCreateSystem,
      profile: canUseProfile,
      project: async (id, byCopy) => {
        const fresh = await current();
        const project = await owners.target(fresh, byCopy ? { workingCopyId: id } : { projectKey: id });
        if (!projectPermissions(fresh, project).includes('canvas.edit')) throw unavailableTarget();
        return project.projectKey;
      },
      create: async input => {
        const result = await operations.execute('design_create_design_system', input, await current());
        if (!result.ok) throw new DesignError(result.error.code, result.error.message, result.error.details);
        if (!result.data || typeof result.data !== 'object' || !('systemId' in result.data) || typeof result.data.systemId !== 'string') throw unavailableTarget();
        return { ...result.data, systemId: result.data.systemId };
      },
      import: input => git.importSystem({ ...input, kind: 'system' }, {
        ...access, requireCurrent: canImportSystem,
        write: task => access.write(async () => { await canImportSystem(); return task(); }),
      }),
      assets: async (id, source, oid, scope) => {
        const fresh = await current();
        const action = 'design_browse_design_system';
        const target = 'projectKey' in scope ? await owners.target(fresh, { projectKey: scope.projectKey }) : undefined;
        if (target) {
          authorize(fresh, action, target);
          if (!('aclVersion' in scope) || scope.aclVersion !== target.aclVersion ||
            (await this.ports.workspace.readManifest(target.workingCopyId)).designSystemRef?.systemId !== id) throw unavailableTarget();
        } else await owners.systemTargets(fresh, undefined, id, action);
        const libraries = await git.uiLibraries();
        return preview.uiPackageUrl({ subject: fresh, target, action, systemId: id }, source, oid,
          expiresAt => libraries.pinPreview(id, source, oid, expiresAt));
      },
    });
  }

  private async documents(url: URL, response: ServerResponse, subject: Subject, systemId: string) {
    const { subjects, owners, workspace } = this.ports;
    const path = dsDocPathSchema.safeParse(url.searchParams.get('docPath'));
    const revision = revisionSchema.safeParse(url.searchParams.get('revision'));
    if (url.search && (url.searchParams.size !== 2 || !path.success || !revision.success)) {
      throw new DesignError('invalid_input', 'A document and reader revision are required.');
    }
    const action = path.success ? 'design_get_ds_doc' : 'design_list_ds_docs';
    await owners.systemTargets(subject, undefined, systemId, action);
    const data = await this.readers.run(async () => path.success
      ? getDesignSystemDoc(workspace, { systemId, docPath: path.data }, revision.data)
      : readDesignSystemOverview(workspace, systemId));
    await owners.systemTargets(await subjects.refresh(subject, 'http'), undefined, systemId, action);
    sendJson(response, 200, { ok: true, data }, 2 * 1024 * 1024);
  }

  private async bootstrap(url: URL, response: ServerResponse, subject: Subject) {
    const { subjects, owners, workspace, previewOrigin } = this.ports;
    const copy = idSchema.safeParse(url.searchParams.get('workingCopyId'));
    const systemId = idSchema.safeParse(url.searchParams.get('systemId'));
    if (url.searchParams.size !== 1 || !copy.success && !systemId.success) throw new DesignError('invalid_input', 'One editor target is required.');
    const identity = (actor: Subject, operations: ServiceIdentity['operations']): ServiceIdentity =>
      ({ actor: actor.kind, mode: 'external', authMode: 'external_session', previewOrigin, operations });
    if (copy.success) {
      const target = await owners.target(subject, { workingCopyId: copy.data });
      authorize(subject, 'design_get_context', target);
      const project = await this.readers.run(() => this.catalog.project(subject, target));
      const currentSubject = await subjects.refresh(subject, 'http');
      const current = await owners.target(currentSubject, { workingCopyId: copy.data });
      if (currentSubject.globalRole !== subject.globalRole || current.aclVersion !== target.aclVersion ||
          current.visibilityVersion !== target.visibilityVersion) throw unavailableTarget();
      const operations = owners.listOperations(currentSubject, { all: [current], visible: [current], permissions: current.permissions });
      return sendJson(response, 200, { ok: true, data: { identity: identity(currentSubject, operations), project } });
    }
    if (!systemId.success) throw unavailableTarget();
    await owners.systemTargets(subject, undefined, systemId.data, 'design_browse_design_system');
    const reader = await this.readers.run(() => readSystemReader(workspace, systemId.data));
    const current = await subjects.refresh(subject, 'http');
    await owners.systemTargets(current, undefined, systemId.data, 'design_browse_design_system');
    const operations = owners.listOperations(current, await owners.index(current));
    sendJson(response, 200, { ok: true, data: { identity: identity(current, operations), reader } }, 12 * 1024 * 1024);
  }

  private async catalogPage(url: URL, response: ServerResponse, subject: Subject) {
    const { owners, subjects, previewOrigin } = this.ports;
    const cursor = url.searchParams.get('cursor');
    const match = cursor && /^([0-9]{1,7}):([a-f0-9]{64})$/.exec(cursor);
    if (url.search && (!match || url.searchParams.size !== 1)) throw new DesignError('invalid_input', 'Invalid catalog cursor.');
    const index = await owners.index(subject);
    authorize(subject, 'design_list_projects', undefined, index.permissions);
    const version = catalogVersion(index);
    if (match && match[2] !== version) throw new DesignError('source_conflict', 'Catalog access changed.');
    const offset = match ? Number(match[1]) : 0;
    const next = offset + catalogPageSize;
    const data = await this.readers.run(() => this.catalog.projects(subject, index, index.visible.slice(offset, next)));
    const fresh = await subjects.refresh(subject, 'http');
    const verified = await owners.index(fresh);
    if (fresh.globalRole !== subject.globalRole || catalogVersion(verified) !== version) throw unavailableTarget();
    const identity: ServiceIdentity = { mode: 'external', actor: fresh.kind, authMode: 'external_session',
      previewOrigin, operations: owners.listOperations(fresh, verified) };
    sendJson(response, 200, { ok: true, data: { ...data, identity, total: index.visible.length,
      nextCursor: next < index.visible.length ? `${next}:${version}` : undefined } }, 12 * 1024 * 1024);
  }
}

function reply(response: ServerResponse, result: OperationResult<unknown>): void {
  const status = result.ok ? 200 : statusFor(result.error.code);
  if (!result.ok && status >= 500) noteExternalHttpFailure(result.error.code);
  sendJson(response, status, result, 12 * 1024 * 1024);
}

function sendResource(request: IncomingMessage, response: ServerResponse, resource: ResourceData): void {
  const image = /^image\/(?:png|jpeg|webp|gif|avif)$/.test(resource.mimeType);
  response.writeHead(200, {
    'Content-Type': resource.mimeType, 'Content-Length': resource.bytes.length, 'Cache-Control': 'private, no-store',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    ...(!image ? { 'Content-Disposition': `attachment; filename="${resource.name.replace(/[^A-Za-z0-9._-]/g, '_')}"` } : {}),
  });
  response.end(request.method === 'HEAD' ? undefined : resource.bytes);
}
