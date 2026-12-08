import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { createService } from '../../src/service/index.js';
import { createApplicationUpdates } from '../../src/service/application-update.js';
import { isNewerRelease } from '../../src/contracts/application-update.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';

const status = '/api/update/status';
const apply = '/api/update/apply';
const installed = '1.9.0';
const newer = '1.10.0';
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

test('coalesces the release lookup and prevents duplicate install requests until failure or restart', async () => {
  const latest = vi.fn(async () => newer);
  let fail = () => {};
  const installing = new Promise<void>((_, reject) => { fail = () => reject(new Error('unavailable')); });
  const update = vi.fn(() => installing);
  const updates = createApplicationUpdates({ mode: 'self_update', currentVersion: installed, latest, update });
  await expect(Promise.all([updates.status(true), updates.status(true)])).resolves.toEqual([
    { mode: 'self_update', currentVersion: installed, availableVersion: newer, phase: 'idle' },
    { mode: 'self_update', currentVersion: installed, availableVersion: newer, phase: 'idle' },
  ]);
  expect(latest).toHaveBeenCalledOnce();
  await expect(updates.apply('2.0.0')).rejects.toMatchObject({ code: 'update_conflict' });
  expect(update).not.toHaveBeenCalled();
  await expect(Promise.all([updates.apply(newer), updates.apply(newer)])).resolves.toEqual([
    { phase: 'updating' }, { phase: 'updating' },
  ]);
  expect(update).toHaveBeenCalledOnce();
  fail();
  await vi.waitFor(async () => expect(await updates.status(true)).toMatchObject({ phase: 'failed' }));
  await updates.apply(newer);
  expect(update).toHaveBeenCalledTimes(2);
});

test('reports only newer stable releases and never checks the feed for an ineligible user', async () => {
  const latest = vi.fn(async () => '1.9.0');
  const updates = createApplicationUpdates({ mode: 'kubernetes', currentVersion: installed, latest });
  await expect(updates.status(false)).resolves.toMatchObject({ mode: 'kubernetes', availableVersion: null });
  expect(latest).not.toHaveBeenCalled();
  await expect(updates.status(true)).resolves.toMatchObject({ availableVersion: null });
  await expect(updates.apply(newer)).rejects.toMatchObject({ code: 'missing_reference' });
});

test.each(['self_update', 'kubernetes'] as const)('uses the existing HTTP authentication and apply policy in %s', async mode => {
  const root = await mkdtemp(path.join(tmpdir(), 'helpra-app-update-'));
  directories.push(root);
  const update = vi.fn(async () => {});
  const service = await createService({ stateDir: root, controlPort: 0, previewPort: 0,
    updates: createApplicationUpdates({ mode, currentVersion: installed, latest: async () => newer, update }) });
  try {
    const get = await fetch(service.controlOrigin + status);
    expect(await get.json()).toMatchObject({ ok: true, data: { mode, currentVersion: installed, availableVersion: mode === 'self_update' ? newer : null } });
    const post = (headers: Record<string, string> = {}) => fetch(service.controlOrigin + apply, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ version: newer }),
    });
    expect((await post({ Origin: service.previewOrigin })).status).toBe(403);
    expect((await post({ 'X-Forwarded-For': '192.0.2.10' })).status).toBe(401);
    expect((await post({ Authorization: `Bearer ${service.agentToken}` })).status).toBe(mode === 'self_update' ? 403 : 404);
    expect((await post()).status).toBe(mode === 'self_update' ? 202 : 404);
    expect(update).toHaveBeenCalledTimes(mode === 'self_update' ? 1 : 0);
  } finally { await service.close(); }
});

test.each(['self_update', 'kubernetes'] as const)('uses the Admin browser role and CSRF for external %s', async mode => {
  const update = vi.fn(async () => {});
  const fixture = await externalEditorFixture({ updates: createApplicationUpdates({ mode, currentVersion: installed,
    latest: async () => newer, update }) });
  try {
    const { headers: admin } = await fixture.session('admin');
    const { headers: member } = await fixture.session('designer');
    const bearer = fixture.bearer('admin', 'http');
    expect((await fixture.raw(status)).status).toBe(401);
    for (const [headers, availableVersion] of [[admin, newer], [member, null], [bearer.headers, null]] as const) {
      const result = await fixture.raw(status, headers);
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body)).toMatchObject({ ok: true, data: { mode, availableVersion } });
    }
    expect((await fixture.raw(apply, { Cookie: admin.Cookie, Origin: admin.Origin }, 'POST', { version: newer })).status).toBe(403);
    for (const headers of [bearer.headers, member]) {
      expect((await fixture.raw(apply, headers, 'POST', { version: newer })).status).toBe(mode === 'self_update' ? 403 : 404);
    }
    expect((await fixture.raw(apply, admin, 'POST', { version: newer })).status).toBe(mode === 'self_update' ? 202 : 404);
    expect(update).toHaveBeenCalledTimes(mode === 'self_update' ? 1 : 0);
  } finally { await fixture.close(); }
});

test('compares numeric versions and accepts only a stable target', () => {
  expect(isNewerRelease(newer, installed)).toBe(true);
  expect(isNewerRelease(installed, newer)).toBe(false);
  expect(isNewerRelease(newer, newer)).toBe(false);
  expect(isNewerRelease(newer, '1.10.0-rc.1')).toBe(true);
  expect(isNewerRelease('1.10.1-beta', newer)).toBe(false);
  expect(isNewerRelease('1.10.1/../path', newer)).toBe(false);
});
