import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { createService } from '../../src/service/index.js';
import { createApplicationUpdates } from '../../src/service/application-update.js';
import { prepareApplicationUpdate } from '../../src/service/installed-application.js';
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
  const updates = createApplicationUpdates({ mode: 'self_update', currentVersion: installed, latest, prepareUpdate: async () => update });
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
  await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());
  fail();
  await vi.waitFor(async () => expect(await updates.status(true)).toMatchObject({ phase: 'failed' }));
  await updates.apply(newer);
  await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(2));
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
    updates: createApplicationUpdates({ mode, currentVersion: installed, latest: async () => newer, prepareUpdate: async () => update }) });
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
    latest: async () => newer, prepareUpdate: async () => update }) });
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

test.skipIf(process.platform === 'win32').each(['local', 'external'] as const)(
  'coalesces slot admission for authorized %s HTTP and releases the lease after a conflict', async kind => {
    const root = await mkdtemp(path.join(tmpdir(), 'helpra-update-http-'));
    directories.push(root);
    const npmCalls = path.join(root, 'npm-called');
    await writeFile(path.join(root, 'npm'), '#!/bin/sh\nprintf called > "$0-called"\nexit 1\n', { mode: 0o700 });
    vi.stubEnv('PATH', [root, process.env.PATH].join(path.delimiter));
    let bothRequested = () => {};
    let allowInstall = () => {};
    const requestsArrived = new Promise<void>(resolve => { bothRequested = resolve; });
    const installAllowed = new Promise<void>(resolve => { allowInstall = resolve; });
    let stateDir = root;
    let applied = 0;
    const prepareRestart = vi.fn(() => { throw new Error('The running service must stay up.'); });
    const prepareUpdate = vi.fn(async (version: string) => {
      await requestsArrived;
      const run = await prepareApplicationUpdate(stateDir, version, prepareRestart);
      return async () => { await installAllowed; await run(); };
    });
    const updates = createApplicationUpdates({ mode: 'self_update', currentVersion: installed, latest: async () => newer, prepareUpdate });
    const sharedUpdates = { ...updates, apply: (version: string) => {
      if (++applied === 2) bothRequested();
      return updates.apply(version);
    } };
    let close: (() => Promise<void>) | undefined;
    try {
      let post: () => Promise<{ status: number; body: unknown }>;
      let health: () => Promise<number>;
      if (kind === 'external') {
        const fixture = await externalEditorFixture({ updates: sharedUpdates });
        close = fixture.close;
        stateDir = fixture.stateDir;
        const { headers } = await fixture.session('admin');
        post = async () => {
          const result = await fixture.raw(apply, headers, 'POST', { version: newer });
          return { status: result.status, body: JSON.parse(result.body) as unknown };
        };
        health = async () => (await fixture.raw('/api/health')).status;
      } else {
        const service = await createService({ stateDir, controlPort: 0, previewPort: 0, updates: sharedUpdates });
        close = service.close;
        post = async () => {
          const result = await fetch(service.controlOrigin + apply, { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ version: newer }) });
          return { status: result.status, body: await result.json() as unknown };
        };
        health = async () => (await fetch(service.controlOrigin + '/api/health')).status;
      }
      const updateDir = path.join(stateDir, 'application-updates');
      const target = path.join(updateDir, newer);
      await mkdir(target, { recursive: true, mode: 0o700 });
      const sentinel = path.join(target, 'contents');
      await writeFile(sentinel, 'Legacy contents');
      const [first, second] = await Promise.all([post(), post()]);
      expect(first).toEqual(second);
      expect(first).toMatchObject({ status: 409, body: { ok: false, error: { code: 'update_conflict',
        details: { reason: 'unverified_update_slot' }, message: expect.stringContaining("application-updates in this instance's state directory"),
      } } });
      expect(prepareUpdate).toHaveBeenCalledOnce();
      expect(await health()).toBe(200);
      expect(await readFile(sentinel, 'utf8')).toBe('Legacy contents');
      await expect(lstat(npmCalls)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(prepareRestart).not.toHaveBeenCalled();
      expect(await updates.status(true)).toMatchObject({ phase: 'failed' });

      await rename(target, path.join(updateDir, 'legacy-fixture'));
      expect(await post()).toEqual({ status: 202, body: { ok: true, data: { phase: 'updating' } } });
      await expect(lstat(npmCalls)).rejects.toMatchObject({ code: 'ENOENT' });
      allowInstall();
      await vi.waitFor(async () => expect(await updates.status(true)).toMatchObject({ phase: 'failed' }));
      expect(await readFile(npmCalls, 'utf8')).toBe('called');
      expect(prepareRestart).not.toHaveBeenCalled();
      expect(await health()).toBe(200);
    } finally {
      allowInstall();
      await close?.();
      vi.unstubAllEnvs();
    }
  },
);

test('compares numeric versions and accepts only a stable target', () => {
  expect(isNewerRelease(newer, installed)).toBe(true);
  expect(isNewerRelease(installed, newer)).toBe(false);
  expect(isNewerRelease(newer, newer)).toBe(false);
  expect(isNewerRelease(newer, '1.10.0-rc.1')).toBe(true);
  expect(isNewerRelease('1.10.1-beta', newer)).toBe(false);
  expect(isNewerRelease('1.10.1/../path', newer)).toBe(false);
});
