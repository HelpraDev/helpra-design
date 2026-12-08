import { get } from 'node:http';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectedDeviceSchema, credentialScopes, oauthPaths, oauthTokensSchema } from '../../src/contracts/external-credentials.js';
import { permits } from '../../src/service/external/policy.js';
import { operationNames } from '../../src/service/external/resource-owner.js';
import { secretDigest } from '../../src/service/external/sessions.js';
import { externalEditorFixture, fixtureRoles, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { controlHost } from '../fixtures/external-network.js';
import { openExternalMcp } from '../fixtures/external-mcp.js';
import { bearer, connectDevice, issuePat, readPayload, tokenForm } from '../fixtures/external-oauth.js';

describe('external MCP with personal credentials', () => {
  let fixture: ExternalEditorFixture;
  beforeAll(async () => { fixture = await externalEditorFixture(); });
  afterAll(async () => { await fixture?.close(); });

  it.each(fixtureRoles)('applies the full project policy to a personal token for %s', async role => {
    const browser = await fixture.session(role);
    const oauth = await connectDevice(fixture, role);
    const mcp = await openExternalMcp(fixture, bearer(oauth.access_token).Authorization);
    const copies = role === 'admin' || role === 'designer' ? [fixture.a, fixture.b] : [fixture.a];
    expect(await mcp.call('design_list_projects', {})).toMatchObject({ ok: true, data: { projects: expect.arrayContaining(
      copies.map(copy => expect.objectContaining({ workingCopyId: copy.workingCopyId }))) } });
    const capabilities = await fixture.capabilities(fixture.a.projectKey, browser.headers);
    const target = (await fixture.store.access({ action: 'listTargets', userId: fixture.memberIds[role] }))
      .find(row => row.workingCopyId === fixture.a.workingCopyId);
    if (!target) throw new Error('Fixture project missing');
    const subject = { userId: fixture.memberIds[role], credentialId: secretDigest(oauth.access_token), authEpoch: 1, scopes: credentialScopes,
      globalRole: role === 'admin' ? 'Admin' : 'Member', channel: 'mcp', audience: 'mcp', kind: 'agent',
      tabKey: 'default', credentialKind: 'bearer', name: role } as const;
    const result = JSON.parse((await mcp.request('tools/list')).body) as { result: { tools: { name: string }[] } };
    const names = new Set(result.result.tools.map(tool => tool.name));
    expect(operationNames).toHaveLength(97);
    for (const name of operationNames) expect(names.has(name), name).toBe(permits(subject, name, target, capabilities.permissions));
    const { contentRevision } = await fixture.editor.workspace.revision(fixture.a.workingCopyId);
    expect(await mcp.call('design_rename_canvas', { workingCopyId: fixture.a.workingCopyId,
      canvasId: 'canvas-landing', name: 'Personal MCP · ' + role, expectedRevision: contentRevision }))
      .toMatchObject(role === 'admin' || role === 'designer' ? { ok: true } : { ok: false, error: { code: 'forbidden' } });
    if (copies.length === 1) expect(await mcp.call('design_get_context', { workingCopyId: fixture.b.workingCopyId }))
      .toMatchObject({ ok: false, error: { code: 'missing_reference' } });
    expect((await fixture.raw('/mcp', mcp.headers, 'DELETE')).status).toBe(200);
  });

  it('isolates MCP sessions by credential and rejects competing auth sources and query credentials', async () => {
    const client = await fixture.session('client');
    const pat = await issuePat(fixture, client);
    const oauth = await connectDevice(fixture, 'designer');
    const headers = bearer(pat.secret);
    const mcp = await openExternalMcp(fixture, headers.Authorization);
    const call = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    for (const cookie of [client.headers.Cookie, 'other=1']) {
      expect((await fixture.raw('/mcp', { ...mcp.headers, Cookie: cookie }, 'POST', call)).status).toBe(401);
    }
    for (const param of ['access_token', 'Authorization', 'token']) {
      expect((await fixture.raw('/mcp?' + new URLSearchParams({ [param]: pat.secret }), mcp.headers, 'POST', call)).status).toBe(401);
    }
    const incoming = bearer(oauth.access_token);
    const swapped = await fixture.raw('/mcp', { ...mcp.headers, ...incoming }, 'POST', call);
    expect(swapped.status).toBe(404);
    const duplicates = { ...mcp.headers, Authorization: [headers.Authorization, incoming.Authorization] };
    expect((await fixture.raw('/mcp', duplicates, 'POST', call)).status).toBe(403);
    expect((await mcp.request('tools/list')).status).toBe(200);
  });

  it('closes a live MCP stream and denies all OAuth audiences and refresh immediately after device revocation', async () => {
    const initial = await connectDevice(fixture, 'client', { label: 'Revoked terminal' });
    const browser = await fixture.session('client');
    const device = readPayload(z.array(connectedDeviceSchema), (await fixture.raw(oauthPaths.devices, browser.headers)).body)
      .find(value => value.label === 'Revoked terminal');
    if (!device) throw new Error('Device not found');
    const api = oauthTokensSchema.parse(JSON.parse((await fixture.form(oauthPaths.token, tokenForm(fixture.controlOrigin,
      { grant_type: 'refresh_token', refresh_token: initial.refresh_token }, 'api'))).body));
    const bridge = oauthTokensSchema.parse(JSON.parse((await fixture.form(oauthPaths.token, tokenForm(fixture.controlOrigin,
      { grant_type: 'refresh_token', refresh_token: api.refresh_token }, 'bridge'))).body));
    expect(bridge.resource).toBe(fixture.controlOrigin + '/api/bridge');
    const bridgePrincipal = () => fixture.store.oauth({ action: 'authenticate', issuer: fixture.controlOrigin, resource: 'bridge',
      digest: secretDigest(bridge.access_token), touch: false, now: Date.now() });
    expect(await bridgePrincipal()).toMatchObject({ ownerId: fixture.memberIds.client });
    expect((await fixture.raw('/mcp', bearer(bridge.access_token))).status).toBe(401);
    const mcp = await openExternalMcp(fixture, bearer(initial.access_token).Authorization);
    let ended: Promise<void> | undefined;
    const opened = new Promise<void>((resolve, reject) => {
      const request = get({ hostname: '127.0.0.1', port: fixture.controlPort, path: '/mcp', headers: {
        ...mcp.headers, Host: controlHost, Accept: 'text/event-stream',
      } }, response => {
        if (response.statusCode !== 200) { response.resume(); reject(new Error('MCP stream did not open')); return; }
        ended = new Promise<void>((done, fail) => { response.once('end', done); response.once('error', fail); });
        response.once('data', () => resolve());
        response.resume();
      });
      request.once('error', reject);
      request.setTimeout(12_000, () => request.destroy(new Error('MCP stream did not close')));
    });
    await opened;
    const url = oauthPaths.devices + '/' + device.id;
    const headers = { ...browser.headers, 'If-Match': `"${device.version}"` };
    expect((await fixture.raw(url, headers, 'DELETE')).status).toBe(200);
    await ended;
    expect((await mcp.request('tools/list')).status).toBe(401);
    expect((await fixture.raw(oauthPaths.identity, bearer(api.access_token))).status).toBe(401);
    expect(await bridgePrincipal()).toBeNull();
    expect(JSON.parse((await fixture.form(oauthPaths.token, tokenForm(fixture.controlOrigin,
      { grant_type: 'refresh_token', refresh_token: bridge.refresh_token }))).body)).toEqual({ error: 'invalid_grant' });
    expect((await fixture.raw(url, headers, 'DELETE')).status).toBe(200);
  });

  it('checks design system ownership for personal MCP and rechecks custom roles and memberships on the next request', async () => {
    const admin = await fixture.session('admin');
    const designer = await connectDevice(fixture, 'designer');
    const reviewer = await connectDevice(fixture, 'reviewer');
    const designerMcp = await openExternalMcp(fixture, bearer(designer.access_token).Authorization);
    const reviewerMcp = await openExternalMcp(fixture, bearer(reviewer.access_token).Authorization);
    const system = await fixture.success('design_create_design_system', { name: 'Owned by Admin' }, admin.headers);
    expect(await designerMcp.call('design_archive_design_system', { systemId: system.systemId, expectedRevision: system.contentRevision }))
      .toMatchObject({ ok: false, error: { code: 'forbidden' } });
    const path = '/api/external/admin/roles/approval-reviewer';
    expect((await fixture.raw(path, { ...admin.headers, 'If-Match': '"1"' }, 'PATCH',
      { name: 'Read only', permissions: ['comments.read'] })).status).toBe(200);
    expect((await reviewerMcp.request('tools/list')).status).toBe(403);
    const fresh = await openExternalMcp(fixture, bearer(reviewer.access_token).Authorization);
    const tools = JSON.parse((await fresh.request('tools/list')).body) as { result: { tools: { name: string }[] } };
    expect(tools.result.tools.map(tool => tool.name)).not.toContain('design_set_artboard_approval');
    const membership = `/api/external/admin/projects/${fixture.a.projectKey}/members/${fixture.memberIds.reviewer}`;
    expect((await fixture.raw(membership, { ...admin.headers, 'If-Match': '"1"' }, 'DELETE')).status).toBe(200);
    expect((await fresh.request('tools/list')).status).toBe(403);
  });
});
