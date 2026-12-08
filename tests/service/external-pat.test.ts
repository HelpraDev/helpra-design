import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { issuedPatSchema, oauthPaths, personalTokenSchema } from '../../src/contracts/external-credentials.js';
import { externalStateFiles } from '../../src/project/design-workspace.js';
import { secretDigest } from '../../src/service/external/sessions.js';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { bearer, issuePat, patInput, readPayload } from '../fixtures/external-oauth.js';
import { openExternalMcp } from '../fixtures/external-mcp.js';

describe('external personal access tokens', () => {
  let fixture: ExternalEditorFixture;
  beforeAll(async () => { fixture = await externalEditorFixture(); });
  afterAll(async () => { await fixture?.close(); });

  it('requires re-auth, returns a secret once and stores only the digest and display prefix', async () => {
    const path = oauthPaths.tokens;
    const designer = await fixture.session('designer');
    const attacker = await fixture.session('client');
    const headers = { ...designer.headers, 'Idempotency-Key': randomUUID() };
    const input = patInput('Personal CLI', 30, ['read']);
    expect((await fixture.raw(path, { ...headers, 'X-CSRF-Token': '' }, 'POST', input)).status).toBe(403);
    expect((await fixture.raw(path, headers, 'POST', { ...input, password: 'Incorrect fixture password' })).status).toBe(400);
    expect((await fixture.raw(path, headers, 'POST', { ...input, ownerId: fixture.memberIds.admin })).status).toBe(400);
    expect((await fixture.raw(path, headers, 'POST', { ...input, days: 1 })).status).toBe(400);
    const issued = await fixture.raw(path, headers, 'POST', input);
    expect(issued.status).toBe(201);
    expect(issued.headers['cache-control']).toBe('no-store');
    const { token, secret } = readPayload(issuedPatSchema, issued.body);
    expect(secret.startsWith(token.displayPrefix)).toBe(true);
    expect(token.lastUsedAt).toBeNull();
    expect(Date.parse(token.expiresAt) - Date.parse(token.createdAt)).toBe(30 * 24 * 60 * 60_000);
    const repeat = await fixture.raw(path, headers, 'POST', input);
    expect(repeat.status).toBe(409);
    expect(repeat.body.includes(secret)).toBe(false);
    expect(readPayload(z.array(personalTokenSchema), (await fixture.raw(path, designer.headers)).body)).toEqual([token]);
    expect(readPayload(z.array(personalTokenSchema), (await fixture.raw(path, attacker.headers)).body)).toEqual([]);
    const db = new DatabaseSync(join(fixture.stateDir, externalStateFiles.database), { readOnly: true });
    try {
      const stored = db.prepare('SELECT * FROM personal_tokens WHERE id = ?').get(token.id);
      expect(stored).toMatchObject({ owner_id: fixture.memberIds.designer, digest: secretDigest(secret), display_prefix: token.displayPrefix });
      expect(JSON.stringify(stored).includes(secret)).toBe(false);
    } finally { db.close(); }

    const api = bearer(secret);
    expect((await fixture.raw(path, api)).status).toBe(403);
    expect((await fixture.raw(oauthPaths.identity, api)).status).toBe(200);
    const list = readPayload(z.array(personalTokenSchema), (await fixture.raw(path, designer.headers)).body);
    expect(list[0]?.lastUsedAt).toEqual(expect.any(String));
    const mcp = await openExternalMcp(fixture, api.Authorization);
    const tools = JSON.parse((await mcp.request('tools/list')).body) as { result: { tools: { name: string }[] } };
    expect(tools.result.tools.map(tool => tool.name)).toContain('design_list_projects');
    expect(tools.result.tools.map(tool => tool.name)).not.toContain('design_rename_canvas');
    expect(await mcp.call('design_rename_canvas', {
      workingCopyId: fixture.a.workingCopyId, canvasId: 'canvas-landing', name: 'Scope check', expectedRevision: fixture.a.contentRevision,
    })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await fixture.store.oauth({ action: 'authenticate', issuer: fixture.controlOrigin, resource: 'mcp',
      digest: secretDigest(secret), touch: false, now: Date.parse(token.expiresAt) })).toBeNull();
  });

  it('revokes at once for an existing MCP session and requires correct owner and version', async () => {
    const session = await fixture.session('client');
    const neighbor = await fixture.session('developer');
    const issued = await issuePat(fixture, session);
    const mcp = await openExternalMcp(fixture, bearer(issued.secret).Authorization);
    expect((await mcp.request('tools/list')).status).toBe(200);
    const route = oauthPaths.tokens + '/' + issued.token.id;
    expect((await fixture.raw(route, session.headers, 'DELETE')).status).toBe(428);
    expect((await fixture.raw(route, { ...neighbor.headers, 'If-Match': '"1"' }, 'DELETE')).status).toBe(404);
    expect((await fixture.raw(route, { ...session.headers, 'If-Match': '"2"' }, 'DELETE')).status).toBe(409);
    const headers = { ...session.headers, 'If-Match': '"1"' };
    expect((await fixture.raw(route, headers, 'DELETE')).status).toBe(200);
    expect((await mcp.request('tools/list')).status).toBe(401);
    expect((await fixture.raw(oauthPaths.identity, bearer(issued.secret))).status).toBe(401);
    expect((await fixture.raw(route, headers, 'DELETE')).status).toBe(200);
    expect((await fixture.raw(oauthPaths.tokens, session.headers)).body.includes(issued.secret)).toBe(false);
  });
});
