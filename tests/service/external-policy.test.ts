import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { standardProjectRoles, type ProjectPermission } from '../../src/contracts/external-access.js';
import type { OperationName } from '../../src/contracts/operations.js';
import { authorize, permits, ruleFor } from '../../src/service/external/policy.js';
import { OPERATION_NAMES } from '../../src/contracts/operation-names.js';
import type { ProjectTarget } from '../../src/service/external/project-protocol.js';
import { operationNames } from '../../src/service/external/resource-owner.js';
import type { Subject } from '../../src/service/external/subjects.js';
import { externalEditorFixture, fixtureRoles, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { externalMcp } from '../fixtures/external-mcp.js';
import { designSystemSkillFieldsSchema, MAX_DOCUMENT_BYTES, SNAPSHOT_SKILL_PATH } from '../../src/contracts/design-system-skill.js';
import { pageSchema } from '../../src/contracts/project.js';

const boardId = 'artboard-landing-desktop';

describe('external permissions policy', () => {
  it('has one rule for every operation, including workflow', () => {
    expect(operationNames.toSorted()).toEqual(OPERATION_NAMES.toSorted());
    for (const name of operationNames) expect(ruleFor(name), name).toBeDefined();
  });

  const account: Subject = { userId: randomUUID(), name: 'Fixture', globalRole: 'Member', authEpoch: 1,
    credentialId: 'a'.repeat(64), credentialKind: 'browser', channel: 'http', audience: 'http', kind: 'human',
    scopes: ['read', 'edit', 'review', 'export', 'admin'], tabKey: 'default' };
  const copy: ProjectTarget = { projectKey: randomUUID(), workingCopyId: 'copy', portableProjectId: 'portable',
    managedLocator: 'projects/fixture', aclVersion: 1, version: 1, lifecycle: 'active', roleId: 'reviewer',
    permissions: ['comments.write', 'approvals.set_status'], trashId: null, archivedAt: null, visibilityVersion: 1 };

  it('grants implied comment reads and independently constrains layout, drawing and lifecycle', () => {
    expect(authorize(account, 'design_list_comments', copy)?.permissions).toContain('comments.read');
    expect(permits(account, 'design_set_artboard_approval', copy)).toBe(true);
    expect(permits(account, 'design_set_artboard_workflow', copy)).toBe(true);
    expect(permits(account, 'design_manage_workflow_statuses', copy)).toBe(false);
    expect(() => authorize(account, 'design_mutate_topology', copy)).toThrow('Action unavailable');
    expect(() => authorize(account, 'design_archive_project', copy)).toThrow('Action unavailable');
    expect(permits(account, 'design_get_ds_doc')).toBe(true);
    const editor = { ...copy, permissions: ['canvas.edit' as const] };
    expect(permits(account, 'design_set_project_design_system', editor)).toBe(true);
    expect(permits(account, 'design_manage_project_component_dirs', editor)).toBe(true);
    expect(permits(account, 'design_create_design_system', undefined, editor.permissions)).toBe(false);
    expect(permits({ ...account, kind: 'agent' }, 'design_delete_comment', copy)).toBe(false);
    expect(permits({ ...account, globalRole: 'Admin' }, 'design_archive_project', { ...copy, roleId: null })).toBe(true);
  });
});

describe('external policy over HTTP and MCP', () => {
  let fx: ExternalEditorFixture;
  beforeAll(async () => { fx = await externalEditorFixture({ tls: true }); }, 30_000);
  afterAll(async () => { await fx?.close(); });

  it.each(fixtureRoles)('applies the operation matrix to %s on HTTP and MCP', async role => {
    const { headers } = await fx.session(role);
    const mcp = await externalMcp(fx, role);
    const list = await fx.success('design_list_projects', {}, headers);
    expect(list.projects.map(p => p.workingCopyId).sort()).toEqual(
      (role === 'admin' || role === 'designer' ? [fx.a.workingCopyId, fx.b.workingCopyId] : [fx.a.workingCopyId]).sort());
    expect(JSON.stringify(list)).not.toContain(fx.directory);
    expect(fx.a.projectId).toBe(fx.b.projectId);
    expect(fx.a.projectKey).not.toBe(fx.b.projectKey);
    const caps = await fx.capabilities(fx.a.projectKey, headers);
    const permissions: ProjectPermission[] = role === 'reviewer' ? ['comments.read', 'approvals.set_status']
      : role === 'admin' ? caps.permissions : standardProjectRoles[role].permissions;
    expect([...caps.permissions].sort()).toEqual([...permissions].sort());
    const http = JSON.parse((await fx.raw('/api/operations', headers)).body) as { data: { name: string }[] };
    const tools = JSON.parse((await mcp.request('tools/list')).body) as { result: { tools: { name: string }[] } };
    const project = (await fx.store.access({ action: 'listTargets', userId: fx.memberIds[role] })).find(row => row.projectKey === fx.a.projectKey);
    if (!project) throw new Error('Missing fixture project');
    const subject: Subject = { userId: fx.memberIds[role], name: role, globalRole: role === 'admin' ? 'Admin' : 'Member',
      credentialId: 'b'.repeat(64), authEpoch: 1, credentialKind: 'browser', channel: 'http', audience: 'http',
      kind: 'human', scopes: ['read', 'edit', 'review', 'export', 'admin'], tabKey: 'default' };
    const listedHttp = new Set(http.data.map(item => item.name));
    const listedMcp = new Set(tools.result.tools.map(item => item.name));
    for (const name of operationNames) {
      const expected = permits(subject, name, project, permissions);
      const mcpSubject: Subject = { ...subject, channel: 'mcp', kind: 'agent', credentialKind: 'bearer', audience: 'mcp' };
      expect(listedHttp.has(name), name).toBe(expected);
      expect(listedMcp.has(name), name).toBe(permits(mcpSubject, name, project, permissions));
    }
    const input = { workingCopyId: fx.a.workingCopyId, detail: 'topology' };
    expect((await fx.success('design_get_context', input, headers)).topology?.artboards.length).toBeGreaterThan(0);
    const mcpTopology = await mcp.call('design_get_context', input);
    expect(mcpTopology.ok).toBe(true);
    expect(mcpTopology.data).toMatchObject({ workingCopyId: fx.a.workingCopyId, topology: { artboards: expect.arrayContaining([
      expect.objectContaining({ value: expect.objectContaining({ id: boardId }) }),
    ]) } });
    const apply = { workingCopyId: fx.a.workingCopyId, canvasId: 'canvas-landing', name: `HTTP ${role}`,
      expectedRevision: (await fx.editor.workspace.revision(fx.a.workingCopyId)).contentRevision };
    const edit = role === 'admin' || role === 'designer';
    expect((await fx.op('design_rename_canvas', apply, headers)).status).toBe(edit ? 200 : 403);
    const next = await fx.editor.workspace.revision(fx.a.workingCopyId);
    expect(await mcp.call('design_rename_canvas', { ...apply, expectedRevision: next.contentRevision, name: `MCP ${role}` }))
      .toMatchObject(edit ? { ok: true, data: { name: `MCP ${role}` } } : { ok: false, error: { code: 'forbidden' } });
    if (!edit) expect((await fx.editor.workspace.revision(fx.a.workingCopyId)).contentRevision).toBe(apply.expectedRevision);
    mcp.revoke();
  });

  it('resolves an override within its copy and denies cross-copy access at every project alias', async () => {
    const { headers } = await fx.session('designer');
    expect((await fx.capabilities(fx.a.projectKey, headers)).role).toBe('designer');
    expect((await fx.capabilities(fx.b.projectKey, headers)).role).toBe('developer');
    const client = await fx.session('client');
    const b = fx.b.workingCopyId;
    for (const target of [`/api/working-copies/${b}/approvals`, `/api/events?workingCopyId=${b}`,
      `/api/external/projects/${fx.b.projectKey}/capabilities`]) {
      expect((await fx.raw(target, client.headers)).status).toBe(404);
    }
    const input = { workingCopyId: b, artboardId: boardId };
    expect((await fx.op('design_render', input, client.headers)).status).toBe(404);
    expect(await (await externalMcp(fx, 'client')).call('design_render', input))
      .toMatchObject({ ok: false, error: { code: 'missing_reference' } });
    expect((await fx.op('design_import', { ...input, sourcePath: '/tmp/fixture' }, headers)).status).toBe(403);
    expect((await fx.op('design_get_context', { workingCopyId: fx.a.workingCopyId, detail: 'files' }, client.headers)).status).toBe(403);
    const developer = await fx.session('developer');
    expect((await fx.op('design_set_artboard_approval', { workingCopyId: fx.a.workingCopyId, artboardId: boardId,
      status: 'approved', expectedRevision: fx.a.contentRevision }, developer.headers)).status).toBe(403);
  });

  it('keeps the same project boundary on stateless MCP requests', async () => {
    const bearer = fx.bearer('client', 'mcp', ['read']);
    const headers = { ...bearer.headers, Accept: 'application/json, text/event-stream' };
    const call = async (workingCopyId: string) => {
      const response = await fx.raw('/mcp', headers, 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'design_get_context', arguments: { workingCopyId, detail: 'summary' } } });
      expect(response.status).toBe(200);
      expect(response.headers['mcp-session-id']).toBeUndefined();
      return JSON.parse((JSON.parse(response.body) as { result: { content: [{ text: string }] } }).result.content[0].text) as unknown;
    };
    expect(await call(fx.a.workingCopyId)).toMatchObject({ ok: true, data: { workingCopyId: fx.a.workingCopyId } });
    expect(await call(fx.b.workingCopyId)).toMatchObject({ ok: false, error: { code: 'missing_reference' } });
    bearer.revoke();
  });

  it('retains safe annotations warnings on a visual-only editor page', async () => {
    const { workingCopyId, rootPath } = fx.a;
    const pageFile = path.join(rootPath, 'canvases/landing/pages/main/page.json');
    const previous = await readFile(pageFile, 'utf8');
    const page = pageSchema.parse(JSON.parse(previous));
    const annotations = Array.from({ length: 34 }, (_, index) => ({
      id: `note-warning-${index}`, kind: 'note', position: { x: index, y: 0 }, width: 200, text: 'a'.repeat(16_000),
      fontSize: 16, weight: 400, italic: false, textColor: '#112233', noteFill: '#445566',
    }));
    try {
      await writeFile(pageFile, JSON.stringify({ ...page, annotations }));
      const { contentRevision } = await fx.editor.workspace.revision(workingCopyId);
      const { headers } = await fx.session('client');
      const response = await fx.raw('/api/editor/topology', headers, 'POST', { workingCopyId, contentRevision, offset: 3 });
      expect(response.status).toBe(200);
      const result = JSON.parse(response.body);
      const safeWarnings = [
        { code: 'topology_metadata_omitted', severity: 'warning', message: 'Oversized topology metadata was omitted.' },
        { code: 'topology_annotations_omitted', severity: 'warning', message: 'Some annotations on this page could not be included.', targetId: page.id },
      ];
      expect(result).toMatchObject({ ok: true, data: { warnings: safeWarnings, coverage: { warnings: safeWarnings } } });
      expect(result.data.topology.pages[0].value.annotations).toBeUndefined();
    } finally { await writeFile(pageFile, previous); }
  });

  it('lets a metadata-only client page a large skill at the pinned revision and denies general source reads', async () => {
    const { workingCopyId, rootPath } = fx.a;
    const mcp = await externalMcp(fx, 'client');
    const skill = path.join(rootPath, SNAPSHOT_SKILL_PATH);
    const body = '# Client-visible skill\n'.padEnd(MAX_DOCUMENT_BYTES + 1, 'a');
    await writeFile(skill, body);
    try {
      const result = await mcp.call('design_get_design_system', { workingCopyId });
      expect(result).toMatchObject({ ok: true, data: { skillDiagnostic: { code: 'skill_size_limit', actualBytes: MAX_DOCUMENT_BYTES + 1 } } });
      const { skillDiagnostic } = designSystemSkillFieldsSchema.parse(result.data);
      if (!skillDiagnostic?.read) throw new Error('Expected a pinned skill continuation');
      const read = skillDiagnostic.read;
      const { contentRevision } = read.arguments;
      await writeFile(skill, '# Changed after metadata');
      const page = await mcp.call(read.tool, read.arguments);
      expect(page).toMatchObject({ ok: true, data: { contentRevision, view: 'skill', nextCursor: expect.any(String),
        chunk: { path: SNAPSHOT_SKILL_PATH, offset: 0, content: expect.stringMatching(/^# Client-visible skill\n/) } } });
      expect(await mcp.call('design_get_context', { workingCopyId, contentRevision, detail: 'files', read: 'chunk',
        paths: ['src/landing.html'] })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
      expect(await mcp.call('design_get_context', { workingCopyId, contentRevision, detail: 'files', read: 'chunk',
        paths: [SNAPSHOT_SKILL_PATH] })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    } finally {
      mcp.revoke();
      await rm(skill);
    }
  });

  it('updates a custom reviewer role and revokes its workflow decisions immediately', async () => {
    const reviewer = await fx.session('reviewer');
    const admin = await fx.session('admin');
    const a = fx.a.workingCopyId;
    const current = await fx.success('design_list_artboard_approvals', { workingCopyId: a }, reviewer.headers);
    const request = { workingCopyId: a, artboardId: boardId, status: 'approved', expectedRevision: current.contentRevision,
      expectedReviewRevision: current.reviewRevision, operationId: 'role-approval', updatedBy: 'forged' };
    expect((await fx.success('design_set_artboard_approval', request, reviewer.headers)).updated[0]?.updatedBy).toBe('reviewer');
    const fresh = await fx.success('design_list_artboard_approvals', { workingCopyId: a }, reviewer.headers);
    const mcp = await externalMcp(fx, 'reviewer');
    expect(await mcp.call('design_set_artboard_approval', { ...request, status: 'needs_rework',
      operationId: 'role-mcp-approval', expectedReviewRevision: fresh.reviewRevision }))
      .toMatchObject({ ok: true, data: { updated: [{ status: 'needs_rework', updatedBy: 'reviewer' }] } });
    expect((await fx.raw('/api/external/admin/roles', reviewer.headers)).status).toBe(403);
    const path = '/api/external/admin/roles/approval-reviewer';
    const permissions = { name: 'Changed Reviewer', permissions: ['comments.read'] };
    expect((await fx.raw(path, admin.headers, 'PATCH', permissions)).status).toBe(428);
    expect((await fx.raw(path, { ...admin.headers, 'If-Match': '"1"' }, 'PATCH', permissions)).status).toBe(200);
    expect((await mcp.request('tools/list')).status).toBe(403);
    expect((await fx.op('design_set_artboard_approval', request, reviewer.headers)).status).toBe(403);
    expect((await fx.raw('/api/external/admin/roles/admin', { ...admin.headers, 'If-Match': '"1"' }, 'PATCH', permissions)).status).toBe(403);
    expect(await fx.store.access({ action: 'setMembership', projectKey: fx.a.projectKey, userId: fx.memberIds.admin,
      expectedVersion: null, overrideRole: 'developer' })).toBeNull();
    expect((await fx.capabilities(fx.a.projectKey, admin.headers)).role).toBe('Admin');
    expect((await fx.capabilities(fx.a.projectKey, reviewer.headers)).operations).not.toContain<OperationName>('design_create_comment');
  });

  it('assigns a design system through canvas.edit even when its editor cannot manage systems or the project', async () => {
    const admin = await fx.session('admin');
    const member = await fx.session('reviewer');
    const role = { roleId: 'canvas-only', name: 'Canvas editor', permissions: ['canvas.edit'] };
    expect((await fx.raw('/api/external/admin/roles', admin.headers, 'POST', role)).status).toBe(201);
    const membership = `/api/external/admin/projects/${fx.b.projectKey}/members/${fx.memberIds.reviewer}`;
    expect((await fx.raw(membership, { ...admin.headers, 'If-None-Match': '*' }, 'PUT', { overrideRole: role.roleId })).status).toBe(200);
    const system = await fx.success('design_create_design_system', { name: 'Project reference system' }, admin.headers);
    const workingCopyId = fx.b.workingCopyId;
    const { contentRevision } = await fx.editor.workspace.revision(workingCopyId);
    const binding = await fx.success('design_set_project_design_system', { workingCopyId,
      expectedRevision: contentRevision, designSystemId: system.systemId }, member.headers);
    expect((await fx.editor.workspace.readManifest(workingCopyId)).designSystemRef?.systemId).toBe(system.systemId);
    expect((await fx.op('design_archive_design_system', { systemId: system.systemId, expectedRevision: system.contentRevision }, member.headers)).status).toBe(403);
    expect((await fx.op('design_archive_project', { workingCopyId, expectedRevision: binding.contentRevision }, member.headers)).status).toBe(403);
    const rolePath = `/api/external/admin/roles/${role.roleId}`;
    const headers = { ...admin.headers, 'If-Match': '"1"' };
    expect((await fx.raw(rolePath, headers, 'DELETE')).status).toBe(409);
    expect((await fx.raw(membership, headers, 'DELETE')).status).toBe(200);
    expect((await fx.raw(rolePath, headers, 'DELETE')).status).toBe(200);
  });

  it('lets Developer create, reply to and edit a discussion while preserving ownership across HTTP and MCP', async () => {
    const developer = await fx.session('developer');
    const client = await fx.session('client');
    const workingCopyId = fx.a.workingCopyId;
    const render = await fx.success('design_render', { workingCopyId, artboardId: boardId }, developer.headers);
    const observed = { renderId: render.renderId, contentRevision: render.contentRevision, theme: render.theme,
      scenario: render.scenario, viewport: render.viewport, scroll: { x: 0, y: 0 } };
    const thread = await fx.success('design_create_comment', { workingCopyId, observed, body: 'Developer feedback',
      target: { kind: 'node', projectId: fx.a.projectId, artboardId: boardId, nodeId: 'landing-cta' } }, developer.headers);
    const authored = thread.messages[0];
    if (!authored) throw new Error('Missing feedback message');
    expect(authored).toMatchObject({ editable: true });
    const target = { workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion };
    const edit = { ...target, editMessageId: authored.id, body: 'Updated developer feedback' };
    expect((await fx.op('design_reply_comment', edit, client.headers)).status).toBe(403);
    const route = `/api/working-copies/${workingCopyId}/comments/${thread.id}/messages/${authored.id}`;
    expect((await fx.raw(route, developer.headers, 'PATCH', { body: edit.body, expectedThreadVersion: thread.threadVersion })).status).toBe(200);
    expect((await fx.op('design_reply_comment', edit, developer.headers)).status).toBe(409);
    const mcp = await externalMcp(fx, 'developer');
    const next = { ...target, expectedThreadVersion: thread.threadVersion + 1 };
    const reply = await mcp.call('design_reply_comment', { ...next, body: 'MCP follow-up' });
    expect(reply).toMatchObject({ ok: true, data: { threadVersion: next.expectedThreadVersion + 1 } });
    const second = (await fx.success('design_list_comments', { workingCopyId, threadId: thread.id }, developer.headers)).threads[0]?.thread.messages[1];
    expect(second).toMatchObject({ editable: true, isOwn: false, author: 'agent', authorName: 'external-test', body: 'MCP follow-up' });
    expect(await mcp.call('design_reply_comment', { ...next, expectedThreadVersion: next.expectedThreadVersion + 1,
      editMessageId: second?.id, body: 'Updated follow-up' })).toMatchObject({ ok: true });
    const read = (await fx.success('design_list_comments', { workingCopyId, threadId: thread.id }, client.headers)).threads[0]?.thread;
    expect(read?.messages.map(message => [message.body, message.editable])).toEqual([
      [edit.body, undefined], ['Updated follow-up', undefined],
    ]);
    expect(read?.extensions).toBeUndefined();
  }, 30_000);

  it('lets a project manager without canvas or Git permissions edit metadata through both HTTP operations', async () => {
    const { projectKey, workingCopyId } = fx.b;
    const roleId = 'project-metadata-manager';
    await fx.store.access({ action: 'saveRole', roleId, name: 'Project metadata manager',
      permissions: ['projects.manage'], version: null, now: Date.now() });
    await fx.store.access({ action: 'setMembership', projectKey, userId: fx.memberIds.reviewer,
      expectedVersion: null, overrideRole: roleId });
    const { headers } = await fx.session('reviewer');
    expect((await fx.capabilities(projectKey, headers)).permissions).toEqual(['projects.manage']);
    const original = await fx.editor.workspace.readManifest(workingCopyId);
    const name = 'Renamed by project manager';
    expect(await fx.success('design_edit_project_metadata', {
      workingCopyId, expectedMetadata: { name: original.name, description: original.description ?? null }, name, description: null,
    }, headers)).toEqual({ name, description: null });
    const { contentRevision } = await fx.editor.workspace.revision(workingCopyId);
    const description = 'Updated by project manager';
    const updated = await fx.success('design_update_project', { workingCopyId, expectedRevision: contentRevision,
      operationId: 'manager-description', description }, headers);
    expect(updated.changedPaths).toEqual(['design.manifest.json']);
    expect(await fx.editor.workspace.readManifest(workingCopyId)).toMatchObject({ name, description });
    expect((await fx.op('design_rename_canvas', { workingCopyId, expectedRevision: updated.contentRevision,
      canvasId: 'canvas-landing', name: 'Forbidden canvas edit' }, headers)).status).toBe(403);
    expect((await fx.raw(`/api/external/projects/${projectKey}/git-sync`, headers)).status).toBe(404);
  });
});
