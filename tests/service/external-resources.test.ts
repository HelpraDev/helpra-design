import { get } from 'node:http';
import { access, readFile, rename, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DesignError } from '../../src/contracts/common.js';
import { legacyApprovalPath, legacyApprovalStateSchema } from '../../src/project/approval-state.js';
import { portableWorkflowPath, portableWorkflowSchema } from '../../src/project/workflow/portable.js';
import { SessionResources } from '../../src/ui/external/resource-cache.js';
import { reconcileRecentHistory } from '../../src/ui/legacyRecents.js';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { externalMcp } from '../fixtures/external-mcp.js';
import { admin as adminAccount, controlHost } from '../fixtures/external-network.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO5+aXYAAAAASUVORK5CYII=';

describe('external resource ownership', () => {
  let fx: ExternalEditorFixture;
  beforeAll(async () => { fx = await externalEditorFixture(); }, 30_000);
  afterAll(async () => { await fx?.close(); });

  it.each([
    { file: 'tokens.json', broken: '{', code: 'invalid_input' },
    { file: 'tokens/foundation.tokens.json', broken: '{', code: 'invalid_input' },
    { file: 'tokens.css', broken: 2 * 1024 * 1024 + 1, code: 'resource_limit' },
    { file: 'tokens/foundation.tokens.json', broken: 2 * 1024 * 1024 + 1, code: 'resource_limit' },
    { file: 'README.md', broken: Buffer.from([0xff]), code: 'invalid_input' },
    { file: 'tokens.css', broken: Buffer.from([0xff]), code: 'invalid_input' },
  ])('backfills external recents when $file fails with $code', async ({ file, broken, code }) => {
    const { headers } = await fx.session('admin');
    const oldest = await fx.success('design_touch_recent', {
      kind: 'canvas', workingCopyId: fx.a.workingCopyId, canvasId: 'canvas-landing',
    }, headers);
    const visits = [];
    for (let index = 0; index < 4; index++) {
      const { systemId } = await fx.success('design_create_design_system', { name: `Recent system ${index}`, preset: 'blank' }, headers);
      visits.unshift((await fx.success('design_touch_recent', { kind: 'design_system', systemId }, headers)).item);
    }
    const [latest, ...otherSystems] = visits;
    if (!latest || latest.kind !== 'design_system') throw new Error('The new system visit is missing');
    const tokensPath = join(fx.editor.workspace.designSystemRoot(latest.systemId), file);
    const healthy = await readFile(tokensPath, 'utf8');
    const list = () => fx.success('design_list_recents', { limit: 4 }, headers);
    const open = () => fx.raw('/api/editor-target?' + new URLSearchParams({ systemId: latest.systemId }), headers);
    expect(await list()).toMatchObject({ items: visits });
    expect(await fx.success('design_list_recents', { workingCopyId: fx.a.workingCopyId, limit: 1 }, headers))
      .toMatchObject({ items: [oldest.item] });
    try {
      if (typeof broken === 'number') await truncate(tokensPath, broken);
      else await writeFile(tokensPath, broken);
      expect(JSON.parse((await open()).body)).toMatchObject({ ok: false, error: { code } });
      expect(await list()).toMatchObject({ items: [...otherSystems, oldest.item], unavailableSystemIds: [latest.systemId] });
      expect((await fx.success('design_list_design_systems', {}, headers)).systems)
        .toContainEqual(expect.objectContaining({ systemId: latest.systemId, available: false }));
    } finally {
      await writeFile(tokensPath, healthy);
    }
    expect((await open()).status).toBe(200);
    expect(await list()).toMatchObject({ items: visits });
    expect((await fx.success('design_list_design_systems', {}, headers)).systems)
      .toContainEqual(expect.objectContaining({ systemId: latest.systemId, available: true }));
  });

  it('reports a missing sole system visit explicitly and keeps a transient read retryable', async () => {
    const admin = await fx.session('admin');
    const { headers } = await fx.session('client');
    const { systemId } = await fx.success('design_create_design_system', { name: 'Only recent system', preset: 'blank' }, admin.headers);
    const { item } = await fx.success('design_touch_recent', { kind: 'design_system', systemId }, headers);
    const list = () => fx.success('design_list_recents', { limit: 4 }, headers);
    expect(await list()).toEqual({ items: [item] });

    const resolve = vi.spyOn(fx.editor.workspace, 'resolveBrowsableDesignSystem')
      .mockRejectedValueOnce(new DesignError('source_conflict', 'The system source changed during the read'));
    const failure = await fx.op('design_list_recents', { limit: 4 }, headers).finally(() => resolve.mockRestore());
    expect(JSON.parse(failure.body)).toMatchObject({ ok: false, error: { code: 'source_conflict' } });
    expect(await list()).toEqual({ items: [item] });

    const descriptor = join(fx.editor.workspace.designSystemRoot(systemId), 'system.json');
    await rename(descriptor, descriptor + '.bak');
    try {
      expect(await list()).toEqual({ items: [], unavailableSystemIds: [systemId] });
    } finally {
      await rename(descriptor + '.bak', descriptor);
    }
    expect(await list()).toEqual({ items: [item] });
  });

  it.each(['design system', 'canvas'] as const)('drops a missing system from cached Recents while a %s has a source conflict', async kind => {
    const admin = await fx.session('admin');
    const { headers } = await fx.session(kind === 'canvas' ? 'designer' : 'reviewer');
    const create = (name: string) => fx.success('design_create_design_system', { name, preset: 'blank' }, admin.headers);
    const missing = await create('Missing recent system');
    const removedVisit = (await fx.success('design_touch_recent', { kind: 'design_system', systemId: missing.systemId }, headers)).item;
    const input = kind === 'canvas'
      ? { kind, workingCopyId: fx.a.workingCopyId, canvasId: 'canvas-landing', pageId: 'page-landing' }
      : { kind: 'design_system', systemId: (await create('Temporarily unreadable system')).systemId };
    const keptVisit = (await fx.success('design_touch_recent', input, headers)).item;
    const list = () => fx.success('design_list_recents', { limit: 4 }, headers);
    const cache = new SessionResources();
    const key = 'home:recents';
    await cache.refresh(key, list);
    expect(cache.get(key)?.data).toEqual({ items: [keptVisit, removedVisit] });

    const workspace = fx.editor.workspace;
    const descriptor = join(workspace.designSystemRoot(missing.systemId), 'system.json');
    await rename(descriptor, descriptor + '.bak');
    const conflict = new DesignError('source_conflict', 'Recent source is changing');
    const resolving = keptVisit.kind === 'canvas'
      ? vi.spyOn(workspace, 'summarizeProjectCatalog').mockRejectedValueOnce(conflict)
      : vi.spyOn(workspace, 'resolveBrowsableDesignSystem').mockRejectedValueOnce(conflict);
    try {
      const partial = await list();
      const unverified = keptVisit.kind === 'canvas'
        ? { unverifiedCanvases: [{
          projectId: keptVisit.projectId, workingCopyId: keptVisit.workingCopyId, canvasId: keptVisit.canvasId, pageId: 'page-landing',
        }] }
        : { unverifiedSystemIds: [keptVisit.systemId] };
      expect(partial).toEqual({ items: [], unavailableSystemIds: [missing.systemId], ...unverified });
      await cache.refresh(key, async (_signal, previous) => reconcileRecentHistory(partial, previous));
      expect(cache.get(key)?.data).toEqual({ ...partial, items: [keptVisit] });
      expect(reconcileRecentHistory(partial, undefined).items).toEqual([]);
      if (keptVisit.kind === 'canvas') {
        expect(reconcileRecentHistory(partial, { items: [{ ...keptVisit, workingCopyId: fx.b.workingCopyId }] }).items).toEqual([]);
        expect(reconcileRecentHistory(partial, { items: [{ ...keptVisit, pageId: 'other-page' }] }).items).toEqual([]);
      }
    } finally {
      resolving.mockRestore();
      await rename(descriptor + '.bak', descriptor);
    }
  });

  it('checks image ownership and subject at both HTTP and MCP resource boundaries', async () => {
    const { headers } = await fx.session('client');
    const other = await fx.session('client');
    const developer = await fx.session('developer');
    const workingCopyId = fx.a.workingCopyId;
    const image = { fileName: 'marker.png', mimeType: 'image/png', base64: png };
    const uploaded = await fx.success('design_upload_review_attachment', { ...image, workingCopyId }, headers);
    const good = await fx.raw(uploaded.url, headers);
    expect(good.status).toBe(200);
    expect(good.bytes.toString('base64')).toBe(png);
    expect((await fx.raw(uploaded.url, other.headers)).status).toBe(404);
    expect((await fx.raw(uploaded.url, developer.headers)).status).toBe(404);
    expect((await fx.raw(uploaded.url)).status).toBe(401);
    const mcp = await externalMcp(fx, 'client');
    const attached = await mcp.call('design_upload_review_attachment', { ...image, workingCopyId });
    expect(attached).toMatchObject({ ok: true, data: { resourceUri: expect.stringMatching(/^helpra-design:\/\/resources\/external-/) } });
    const { resourceUri } = attached.data as { resourceUri: string };
    const binary = JSON.parse((await mcp.request('resources/read', { uri: resourceUri })).body) as { result?: { contents: unknown[] } };
    expect(binary.result?.contents).toEqual([{ uri: resourceUri, mimeType: 'image/png', blob: png }]);
    expect(JSON.parse((await mcp.request('resources/read', { uri: uploaded.resourceUri })).body)).toHaveProperty('error');
    const resources = JSON.parse((await mcp.request('resources/list')).body) as { result: { resources: { uri: string }[] } };
    expect(resources.result.resources.map(entry => entry.uri)).toEqual(['helpra-design://guides/helpra-design']);
    expect(await mcp.call('design_upload_review_attachment', { ...image, workingCopyId: fx.b.workingCopyId }))
      .toMatchObject({ ok: false, error: { code: 'missing_reference' } });
  });

  it('authorizes global system reads and reserves archive/purge for creators with the permission', async () => {
    const admin = await fx.session('admin');
    const designer = await fx.session('designer');
    const developer = await fx.session('developer');
    const first = await fx.success('design_create_design_system', { name: 'System Alpha' }, admin.headers);
    const owned = await fx.success('design_create_design_system', { name: 'System Beta' }, designer.headers);
    expect(await fx.store.access({ action: 'removeMembership', projectKey: fx.a.projectKey,
      userId: fx.memberIds.developer, expectedVersion: 1 })).toMatchObject({ version: null });
    expect((await fx.success('design_list_projects', {}, developer.headers)).projects).toEqual([]);
    const list = await fx.success('design_list_design_systems', {}, developer.headers);
    expect(list.systems.map(system => system.systemId)).toEqual(expect.arrayContaining([first.systemId, owned.systemId]));
    expect(JSON.stringify(list)).not.toContain(fx.directory);
    expect(await fx.success('design_list_ds_docs', { systemId: first.systemId }, (await fx.session('client')).headers))
      .toMatchObject({ docs: expect.arrayContaining([expect.objectContaining({ docPath: 'README.md' })]) });
    const rejected = await fx.op('design_archive_design_system', { systemId: first.systemId, expectedRevision: first.contentRevision }, designer.headers);
    expect(rejected.status).toBe(403);
    const archive = await fx.success('design_archive_design_system', { systemId: owned.systemId, expectedRevision: owned.contentRevision }, designer.headers);
    expect((await fx.raw(`/api/design-systems/${owned.systemId}/docs`, developer.headers)).status).toBe(404);
    expect(await fx.success('design_purge_design_system', { systemId: owned.systemId, archiveId: archive.archiveId }, designer.headers))
      .toMatchObject({ purged: true });
    expect((await fx.raw(`/api/design-systems/${first.systemId}/docs`, developer.headers)).status).toBe(200);
    expect(await fx.success('design_list_assets', { target: { kind: 'design_system', systemId: first.systemId } }, developer.headers))
      .toMatchObject({ assets: expect.any(Array) });
  }, 20_000);

  it('separates current source from an Admin archive and requires an active credential for its ticket', async () => {
    const admin = await fx.session('admin');
    const designer = await fx.session('designer');
    const workingCopyId = fx.a.workingCopyId;
    const contentRevision = (await fx.editor.workspace.revision(workingCopyId)).contentRevision;
    const review = await fx.success('design_get_artboard_workflow', { workingCopyId }, designer.headers);
    const workflow = await fx.success('design_manage_workflow_statuses', { workingCopyId, action: 'create', operationId: 'archive-workflow-setting',
      expectedWorkflowVersion: review.workflowVersion, name: 'Ready for sign-off', color: 'blue', category: 'pending_approval' }, designer.headers);
    const custom = workflow.statuses.find(status => status.name === 'Ready for sign-off');
    if (!custom) throw new Error('Missing workflow status.');
    const artboardId = 'artboard-landing-desktop';
    await fx.success('design_set_artboard_workflow', { workingCopyId, artboardIds: [artboardId], statusId: custom.statusId,
      operationId: 'archivable-status', expectedRevision: contentRevision, expectedReviewRevision: review.reviewRevision,
      expectedWorkflowVersion: workflow.workflowVersion }, designer.headers);
    const prepared = { workingCopyId, contentRevision, requestId: 'archive-example' };
    expect((await fx.op('design_prepare_source_export', prepared, designer.headers)).status).toBe(403);
    const current = await fx.success('design_export', { workingCopyId, scope: { kind: 'project' }, format: 'source' }, designer.headers);
    const file = current.files[0];
    if (!file) throw new Error('Source ZIP is unavailable');
    const bytes = (await fx.raw(file.resource.url, designer.headers)).bytes;
    const names = Object.keys(unzipSync(bytes));
    expect(names).toContain('design.manifest.json');
    expect(names.some(name => name.startsWith('.system/'))).toBe(false);
    const started = await fx.success('design_prepare_source_export', prepared, admin.headers);
    let job = started;
    for (let attempt = 0; attempt < 50 && job.state === 'preparing'; attempt++) {
      await pause(100);
      job = await fx.success('design_get_source_export', { workingCopyId, exportId: started.exportId }, admin.headers);
    }
    expect(job.state).toBe('ready');
    if (job.state !== 'ready') throw new Error(JSON.stringify(job));
    const route = new URL(job.download.url).pathname;
    expect((await fx.raw(route, designer.headers)).status).toBe(404);
    expect((await fx.raw(route)).status).toBe(401);
    const body = await fx.raw(route, admin.headers);
    expect(body.status).toBe(200);
    const stored = unzipSync(body.bytes);
    const archive = Object.keys(stored);
    expect(archive.some(name => name.includes('.system/history/'))).toBe(true);
    expect(archive.some(name => name.includes('.system/local/') || name.endsWith('.sqlite'))).toBe(false);
    function member(relative: string) {
      const bytes = stored['project/' + relative];
      if (!bytes) throw new Error('Missing review checkpoint member.');
      return JSON.parse(Buffer.from(bytes).toString('utf8')) as unknown;
    }
    expect(legacyApprovalStateSchema.parse(member(legacyApprovalPath)).approvals[artboardId]).toMatchObject({ status: 'pending_approval' });
    expect(portableWorkflowSchema.parse(member(portableWorkflowPath))).toMatchObject({ contentRevision,
      assignments: { [artboardId]: custom.statusId }, statuses: expect.arrayContaining([expect.objectContaining({ name: custom.name })]) });
    expect((await fx.raw(route, admin.headers)).status).toBe(404);
    const fresh = await fx.success('design_get_source_export', { workingCopyId, exportId: started.exportId }, admin.headers);
    expect(fresh.state).toBe('ready');
    if (fresh.state !== 'ready') throw new Error('Fresh ticket unavailable');
    await fx.store.revokeSession({ digest: admin.digest, now: Date.now() });
    expect((await fx.raw(new URL(fresh.download.url).pathname, admin.headers)).status).toBe(401);
  }, 20_000);

  it('closes an already open SSE stream and retires existing MCP sessions when a membership is removed', async () => {
    const member = await fx.session('client');
    const admin = await fx.session('admin');
    const mcp = await externalMcp(fx, 'client');
    let end: Promise<void> | undefined;
    const started = new Promise<void>((resolve, reject) => {
      const stream = get({ hostname: '127.0.0.1', port: fx.controlPort, path: `/api/events?workingCopyId=${fx.a.workingCopyId}`,
        headers: { ...member.headers, Host: controlHost } }, response => {
        expect(response.statusCode).toBe(200);
        end = new Promise<void>((done, fail) => { response.once('end', done); response.once('error', fail); });
        response.once('data', () => resolve());
        response.resume();
      });
      stream.once('error', reject);
      stream.setTimeout(5000, () => stream.destroy(new Error('SSE stayed open past revocation')));
    });
    await started;
    const path = `/api/external/admin/projects/${fx.a.projectKey}/members/${fx.memberIds.client}`;
    expect((await fx.raw(path, { ...admin.headers, 'If-Match': '"1"' }, 'DELETE')).status).toBe(200);
    await end;
    expect((await mcp.request('tools/list')).status).toBe(403);
    expect((await fx.raw(`/api/events?workingCopyId=${fx.a.workingCopyId}`, member.headers)).status).toBe(404);
  });

  it('archives, restores and removes a managed project only with fresh browser confirmation', async () => {
    const admin = await fx.session('admin');
    const otherAdminSession = await fx.session('admin');
    const designer = await fx.session('designer');
    const project = await fx.success('design_create_project', { name: 'Archive fixture', operationId: 'purge-example' }, admin.headers);
    const workingCopyId = project.workingCopyId;
    const root = (await fx.editor.workspace.getProject(workingCopyId)).rootPath;
    const archiveInput = { workingCopyId, expectedRevision: project.contentRevision };
    expect((await fx.op('design_archive_project', archiveInput, designer.headers)).status).toBe(404);
    const archived = JSON.parse((await fx.op('design_archive_project', archiveInput, admin.headers)).body).data as
      { trashId: string; projectKey: string; version: number };
    expect((await fx.op('design_get_context', { workingCopyId }, admin.headers)).status).toBe(404);
    expect((await fx.op('design_restore_archived_project', { trashId: archived.trashId }, admin.headers)).status).toBe(200);
    expect((await fx.op('design_get_context', { workingCopyId }, admin.headers)).status).toBe(200);
    const next = JSON.parse((await fx.op('design_archive_project', archiveInput, admin.headers)).body).data as typeof archived;
    const request = { trashId: next.trashId, confirmPurge: true };
    const path = `/api/external/projects/${next.projectKey}/purge-confirmation`;
    expect(next.trashId).not.toBe(archived.trashId);
    expect((await fx.op('design_purge_project', request, admin.headers)).status).toBe(403);
    expect((await fx.raw(path, { ...admin.headers, 'If-Match': `"${archived.version}"` }, 'POST', { password: adminAccount.password })).status).toBe(409);
    const confirmed = await fx.raw(path, { ...admin.headers, 'If-Match': `"${next.version}"` }, 'POST', { password: adminAccount.password });
    expect(confirmed.status).toBe(200);
    const proof = (JSON.parse(confirmed.body) as { data: { confirmation: string } }).data.confirmation;
    const headers = { 'X-Helpra-Confirmation': proof };
    expect((await fx.op('design_purge_project', request, { ...otherAdminSession.headers, ...headers })).status).toBe(404);
    const purged = await fx.success('design_purge_project', request, { ...admin.headers, ...headers });
    expect(purged).toEqual({ trashId: next.trashId, purged: true });
    expect((await fx.op('design_purge_project', request, { ...admin.headers, ...headers })).status).toBe(404);
    await expect(access(root)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fx.editor.workspace.getProject(fx.b.workingCopyId)).resolves.toBeDefined();
  }, 20_000);
});
