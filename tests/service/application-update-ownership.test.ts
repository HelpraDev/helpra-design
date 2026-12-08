import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { applicationVersion } from '../../src/service/application-update.js';
import { tryAcquireFileLease } from '../../src/project/file-lease.js';
import { release, selectedRelease, observeUpdateProcess, ownersModule, storageModule, updateFixture } from '../fixtures/application-update.js';
import { request, stopCli, writeAdminFixture } from '../fixtures/external-network.js';
import { ensurePrivateDirectory } from '../../src/service/external/private-storage.js';

const linux = test.skipIf(process.platform !== 'linux');
type Fixture = Awaited<ReturnType<typeof updateFixture>>;

async function seedReceipt(fixture: Fixture, contents = JSON.stringify({ schemaVersion: 1, version: release, installId: randomUUID() })) {
  await ensurePrivateDirectory(fixture.updates);
  await mkdir(fixture.slot(), { mode: 0o700, recursive: true });
  await writeFile(path.join(fixture.slot(), 'installation.json'), contents, { mode: 0o600 });
  return contents;
}

async function waitForEvent(fixture: Fixture, event: string) {
  await vi.waitFor(async () => expect(await fixture.events(event)).not.toEqual([]), { timeout: 10_000 });
}

linux.each(['admission', 'handoff'] as const)('updates through %s while an unrelated Node process redirects warnings', async phase => {
  const fixture = await updateFixture();
  let unrelated: ReturnType<typeof observeUpdateProcess> | undefined;
  if (phase === 'handoff') Object.assign(fixture.env, { UPDATE_FIXTURE_HANDOFF_GATE: '1' });
  const previous = fixture.startDaemon();
  const startUnrelated = async () => {
    const script = path.join(fixture.root, 'unrelated.mjs');
    await writeFile(script, 'console.log(JSON.stringify({ event: "ready" })); setInterval(() => {}, 1000);');
    unrelated = observeUpdateProcess(['--redirect-warnings', path.join(fixture.root, 'warnings.log'), script], process.env);
    await vi.waitFor(() => expect(unrelated?.ready).toBe(true));
  };
  try {
    await fixture.packageRecipe('healthy');
    await fixture.expectHealth(applicationVersion);
    if (phase === 'admission') await startUnrelated();
    const response = await fixture.apply();
    expect(response.status, await response.text()).toBe(202);
    if (phase === 'handoff') {
      await waitForEvent(fixture, 'handoff-wait');
      await startUnrelated();
      await fixture.flag('allow-handoff');
    }
    await fixture.expectHealth(release);
    await vi.waitFor(async () => expect(await readFile(fixture.pointer, 'utf8')).toBe(release));
    expect(unrelated?.child.exitCode).toBeNull();
  } finally {
    if (unrelated) await stopCli(unrelated.child);
    await stopCli(previous.child);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

linux.each(['read error', 'invalid JSON'] as const)('recovers the closed service when checking the handoff receipt fails with %s', async fault => {
  const fixture = await updateFixture();
  Object.assign(fixture.env, { UPDATE_FIXTURE_HANDOFF_GATE: '1' });
  const previous = fixture.startDaemon();
  try {
    await fixture.packageRecipe('healthy');
    await fixture.expectHealth(applicationVersion);
    const origins = { controlOrigin: fixture.origin, previewOrigin: `http://127.0.0.1:${fixture.previewPort}` };
    expect(await (await fetch(fixture.origin + '/api/health')).json()).toMatchObject(origins);
    expect((await fixture.apply()).status).toBe(202);
    await waitForEvent(fixture, 'handoff-wait');
    await expect(fetch(fixture.origin + '/api/health', { signal: AbortSignal.timeout(1000) })).rejects.toThrow();
    const receiptPath = path.join(fixture.slot(), 'installation.json');
    const slot = await lstat(fixture.slot(), { bigint: true });
    if (fault === 'read error') await fixture.flag('deny-handoff-receipt-read');
    else await writeFile(receiptPath, '{');
    const receipt = await readFile(receiptPath, 'utf8');
    await fixture.flag('allow-handoff');

    await fixture.expectHealth(applicationVersion);
    expect(await (await fetch(fixture.origin + '/api/health')).json()).toMatchObject(origins);
    expect(previous.diagnostics).toContain('helpra_design_update_handoff_unverified');
    if (fault === 'read error') expect(await fixture.events('handoff-receipt-read-denied')).toHaveLength(1);
    expect(await fixture.events('candidate')).toEqual([]);
    expect(await fixture.retired()).toEqual([]);
    expect((await lstat(fixture.slot(), { bigint: true })).ino).toBe(slot.ino);
    expect(await readFile(receiptPath, 'utf8')).toBe(receipt);
    await expect(lstat(fixture.pointer)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await stopCli(previous.child);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

linux('recovers the closed service after a stale handoff while another profile owns the slot', async () => {
  const fixture = await updateFixture();
  let previous: ReturnType<typeof fixture.startDaemon> | undefined;
  let other: ReturnType<typeof observeUpdateProcess> | undefined;
  try {
    await fixture.selectReceiptlessPrevious();
    Object.assign(fixture.env, { UPDATE_FIXTURE_HANDOFF_GATE: '1' });
    previous = fixture.startDaemon();
    await fixture.packageRecipe('healthy');
    await fixture.expectHealth(selectedRelease);
    expect((await fixture.apply()).status).toBe(202);
    await waitForEvent(fixture, 'handoff-wait');
    await expect(fetch(fixture.origin + '/api/health', { signal: AbortSignal.timeout(1000) })).rejects.toThrow();
    await rename(fixture.slot(), path.join(fixture.updates, 'moved-by-fixture'));
    const receipt = await seedReceipt(fixture);
    const packageRoot = await fixture.copyPreviousPackage(fixture.slot(), release);
    const otherProfile = await updateFixture(await mkdtemp(path.join(fixture.root, 'separate-profile-')));
    other = observeUpdateProcess(['dist/service/daemon-entry.js', ...otherProfile.args], otherProfile.env, packageRoot);
    await otherProfile.expectHealth(release);
    const exclusive = await tryAcquireFileLease(fixture.inUseLease(), 'exclusive');
    exclusive?.();
    expect(exclusive).toBeUndefined();
    const slot = await lstat(fixture.slot(), { bigint: true });
    await fixture.flag('allow-handoff');

    await Promise.all([fixture.expectHealth(selectedRelease), otherProfile.expectHealth(release)]);
    expect(previous.diagnostics).toContain('helpra_design_update_handoff_unverified');
    expect(await readFile(fixture.pointer, 'utf8')).toBe(selectedRelease);
    expect((await lstat(fixture.slot(), { bigint: true })).ino).toBe(slot.ino);
    expect(await readFile(path.join(fixture.slot(), 'installation.json'), 'utf8')).toBe(receipt);
    expect(await fixture.retired()).toEqual([]);
    expect(await fixture.events('candidate')).toEqual([]);
  } finally {
    if (other) await stopCli(other.child);
    if (previous) await stopCli(previous.child);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

linux('replaces only a managed idle slot without descending into a nested mount', async () => {
  const fixture = await updateFixture();
  const previous = fixture.startDaemon();
  try {
    const oldReceipt = await seedReceipt(fixture);
    const mount = path.join(fixture.slot(), 'nested-mount');
    await mkdir(mount);
    await writeFile(path.join(mount, 'sentinel'), 'Preserve the nested volume');
    const originalDevice = (await lstat(mount, { bigint: true })).dev;
    expect(originalDevice).toBe((await lstat(fixture.slot(), { bigint: true })).dev);
    await fixture.flag('trace-mount');
    await fixture.packageRecipe('healthy');
    await fixture.expectHealth(applicationVersion);
    expect((await fixture.apply()).status).toBe(202);
    await fixture.expectHealth(release);
    await vi.waitFor(async () => expect(await readFile(fixture.pointer, 'utf8')).toBe(release));
    const [retired] = await fixture.retired();
    if (!retired) throw new Error('The idle slot was not retired');
    expect(await readFile(path.join(fixture.updates, retired, 'nested-mount', 'sentinel'), 'utf8')).toBe('Preserve the nested volume');
    expect(await readFile(path.join(fixture.updates, retired, 'installation.json'), 'utf8')).toBe(oldReceipt);
    expect(await fixture.events('nested-mount-access')).toEqual([]);
    expect(await fixture.events('rename')).toContainEqual(expect.objectContaining({ source: release, destination: retired, anchored: true }));
  } finally {
    await stopCli(previous.child);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

linux.each(['broken receipt', 'foreign receipt', 'ordinary file', 'symlink in U', 'Windows junction in U'] as const)(
  'leaves a %s intact at admission', async defect => {
    const fixture = await updateFixture();
    let previous: ReturnType<typeof fixture.startDaemon> | undefined;
    try {
      await mkdir(fixture.updates, { mode: 0o700 });
      const outside = path.join(fixture.root, 'outside');
      await mkdir(outside);
      await writeFile(path.join(outside, 'sentinel'), 'Keep this outside the update cache');
      if (defect === 'broken receipt') await seedReceipt(fixture, '{');
      if (defect === 'foreign receipt') await seedReceipt(fixture, JSON.stringify({ schemaVersion: 1, version: selectedRelease, installId: randomUUID() }));
      if (defect === 'ordinary file') await writeFile(fixture.slot(), 'Keep the occupied name');
      if (defect.endsWith('in U')) await symlink(outside, fixture.slot(), 'junction');
      if (defect === 'Windows junction in U') await fixture.flag('simulate-windows');
      const before = await lstat(fixture.slot(), { bigint: true });
      previous = fixture.startDaemon();
      await fixture.expectHealth(applicationVersion);
      const response = await fixture.apply();
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: 'update_conflict', details: { reason: 'unverified_update_slot' } } });
      expect((await lstat(fixture.slot(), { bigint: true })).ino).toBe(before.ino);
      expect(await readFile(path.join(outside, 'sentinel'), 'utf8')).toBe('Keep this outside the update cache');
      expect(await fixture.events('rename')).toEqual([]);
      expect(await fixture.events('npm')).toEqual([]);
      await fixture.expectHealth(applicationVersion);
    } finally {
      if (previous) await stopCli(previous.child);
      await rm(fixture.root, { recursive: true, force: true });
    }
  },
);

linux('refuses a redirected POSIX parent and mismatched storage or slot names', async () => {
  const fixture = await updateFixture();
  try {
    const original = await seedReceipt(fixture);
    const otherState = path.join(fixture.root, 'other');
    const otherSlot = path.join(otherState, 'application-updates', release);
    await mkdir(otherSlot, { mode: 0o700, recursive: true });
    await writeFile(path.join(otherSlot, 'installation.json'), original, { mode: 0o600 });
    const probe = observeUpdateProcess(['--input-type=module', '--eval', `
      import { rename, symlink } from 'node:fs/promises';
      import path from 'node:path';
      import { UpdateStorage, openHandoffStorage } from ${JSON.stringify(storageModule)};
      import { retireFailedInstall } from ${JSON.stringify(ownersModule)};
      const [state, otherState, version] = process.argv.slice(1);
      const storage = await UpdateStorage.open(state);
      const release = await storage.installLease();
      try {
        const identity = await storage.readInstall(version);
        if (!release || !identity) throw new Error('The owned setup is missing');
        const rejected = async action => {
          try { await action(); } catch { return; }
          throw new Error('The path should have been refused');
        };
        await rejected(() => openHandoffStorage({
          ...storage.handoffLocation, location: { ...storage.location, directory: path.join(otherState, 'application-updates') },
        }));
        await rejected(() => retireFailedInstall(storage, { ...identity, version: '..' }));
        await rename(state, state + '-moved');
        await symlink(otherState, state, 'junction');
        await rejected(() => retireFailedInstall(storage, identity));
      } finally { release?.(); await storage.close(); }
    `, '--', fixture.state, otherState, release], fixture.env);
    try {
      await vi.waitFor(() => expect(probe.child.exitCode).toBe(0), { timeout: 10_000 });
      expect(await fixture.events('rename')).toEqual([]);
      expect(await readFile(path.join(otherSlot, 'installation.json'), 'utf8')).toBe(original);
      expect(await readFile(path.join(fixture.state + '-moved', 'application-updates', release, 'installation.json'), 'utf8')).toBe(original);
    } finally { await stopCli(probe.child); }
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});

function attemptRetirement(fixture: Fixture) {
  return observeUpdateProcess(['--input-type=module', '--eval', `
    import { UpdateStorage } from ${JSON.stringify(storageModule)};
    import { retireFailedInstall } from ${JSON.stringify(ownersModule)};
    const [state, target] = process.argv.slice(1);
    const storage = await UpdateStorage.open(state);
    let release;
    try {
      const current = await storage.readInstall(target);
      if (!current) throw new Error('The trial receipt is missing');
      release = await storage.installLease();
      if (!release) process.exitCode = 20;
      else try { await retireFailedInstall(storage, current); } catch { process.exitCode = 21; }
    } finally { release?.(); await storage.close(); }
  `, '--', fixture.state, release], fixture.env);
}

test.each(['cli', 'daemon', 'external'] as const)('keeps a shared lease for a live relative %s launch', async mode => {
  const fixture = await updateFixture();
  let running: ReturnType<typeof observeUpdateProcess> | undefined;
  let previous: ReturnType<typeof fixture.startDaemon> | undefined;
  try {
    const receipt = await seedReceipt(fixture);
    const install = await fixture.copyPreviousPackage(fixture.slot(), release);
    const profile = await updateFixture(await mkdtemp(path.join(fixture.root, 'separate-profile-')));
    const host = 'design.example.test';
    const cli = 'bin/helpra-design.mjs';
    let argv: string[];
    if (mode === 'daemon') argv = ['dist/service/daemon-entry.js', ...profile.args];
    else if (mode === 'external') argv = [cli, 'start', '--external', '--state-dir', profile.state,
      '--public-origin', `https://${host}`, '--tls-mode', 'proxy', '--bootstrap-admin-file', await writeAdminFixture(profile.root),
      '--proxy-control-port', String(profile.controlPort), '--proxy-preview-port', String(profile.previewPort)];
    else argv = [cli, 'start', '--state-dir', profile.root, '--port', String(profile.controlPort),
      '--preview-port', String(profile.previewPort), '--no-skills'];
    const expectRunning = () => mode !== 'external' ? profile.expectHealth(release) : vi.waitFor(async () => {
      const health = await request(profile.controlPort, { path: '/api/health', headers: { host } });
      expect(health.status).toBe(200);
      expect(JSON.parse(health.body)).toMatchObject({ version: release });
    }, { timeout: 12_000 });
    running = observeUpdateProcess(argv, profile.env, install);
    await expectRunning();
    const slot = await lstat(fixture.slot(), { bigint: true });
    const shared = await tryAcquireFileLease(fixture.inUseLease(), 'shared');
    shared?.();
    expect(shared).toBeTypeOf('function');
    const exclusive = await tryAcquireFileLease(fixture.inUseLease(), 'exclusive');
    exclusive?.();
    expect(exclusive).toBeUndefined();

    const probe = attemptRetirement(fixture);
    try {
      await vi.waitFor(() => expect(probe.child.exitCode).not.toBeNull(), { timeout: 10_000 });
      expect(probe.child.exitCode).toBe(21);
    } finally { await stopCli(probe.child); }
    previous = fixture.startDaemon();
    await fixture.expectHealth(applicationVersion);
    const response = await fixture.apply();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'update_conflict', details: { reason: 'unverified_update_slot' } } });
    expect((await lstat(fixture.slot(), { bigint: true })).ino).toBe(slot.ino);
    expect(await readFile(path.join(fixture.slot(), 'installation.json'), 'utf8')).toBe(receipt);
    expect(await fixture.events('rename')).toEqual([]);
    expect(await fixture.events('npm')).toEqual([]);
    await Promise.all([fixture.expectHealth(applicationVersion), expectRunning()]);
    await stopCli(running.child);
    running = undefined;
    const released = await tryAcquireFileLease(fixture.inUseLease(), 'exclusive');
    released?.();
    expect(released).toBeTypeOf('function');
  } finally {
    if (previous) await stopCli(previous.child);
    if (running) await stopCli(running.child);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

linux('restarts the previous service even when a shared lease prevents retiring the failed trial', async () => {
  const fixture = await updateFixture();
  const previous = fixture.startDaemon();
  let releaseOwner: (() => void) | undefined;
  try {
    await fixture.packageRecipe('gate-crash');
    await fixture.expectHealth(applicationVersion);
    expect((await fixture.apply()).status).toBe(202);
    await waitForEvent(fixture, 'candidate');
    releaseOwner = await tryAcquireFileLease(fixture.inUseLease(), 'shared');
    expect(releaseOwner).toBeTypeOf('function');
    const deployed = await lstat(fixture.slot(), { bigint: true });
    const receiptPath = path.join(fixture.slot(), 'installation.json');
    const receipt = await readFile(receiptPath, 'utf8');
    await fixture.flag('allow-ready');
    await vi.waitFor(() => expect(previous.diagnostics).toContain('helpra_design_update_cache_cleanup_failed'), { timeout: 10_000 });
    expect(previous.diagnostics).toContain('helpra_design_update_reverted');
    await fixture.expectHealth(applicationVersion);
    expect((await lstat(fixture.slot(), { bigint: true })).ino).toBe(deployed.ino);
    expect(await readFile(receiptPath, 'utf8')).toBe(receipt);
    expect(await fixture.retired()).toEqual([]);
    await expect(lstat(fixture.pointer)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    releaseOwner?.();
    await stopCli(previous.child);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

linux('preserves a live second trial during a late rollback and after its supervisor exits', async () => {
  const fixture = await updateFixture();
  let first: ReturnType<typeof fixture.startInstall> | undefined;
  let second: ReturnType<typeof fixture.startInstall> | undefined;
  let trialPid: number | undefined;
  try {
    await fixture.selectReceiptlessPrevious();
    await fixture.packageRecipe('crash');
    first = fixture.startInstall(true);
    await waitForEvent(fixture, 'handoff-wait');
    const receiptPath = path.join(fixture.slot(), 'installation.json');
    const oldReceipt = await readFile(receiptPath, 'utf8');
    await fixture.packageRecipe('gate');
    second = fixture.startInstall();
    await waitForEvent(fixture, 'candidate');
    const [trial] = await fixture.events('candidate');
    const pid = trial?.pid;
    if (!pid) throw new Error('The second installation did not start a trial');
    trialPid = pid;
    const newReceipt = await readFile(receiptPath, 'utf8');
    const inode = (await lstat(fixture.slot(), { bigint: true })).ino;
    expect(newReceipt).not.toBe(oldReceipt);
    await fixture.flag('allow-handoff');
    await waitForEvent(fixture, 'handoff-resume');
    const held = attemptRetirement(fixture);
    try { await vi.waitFor(() => expect(held.child.exitCode).toBe(20)); }
    finally { await stopCli(held.child); }

    await stopCli(second.child, 'SIGKILL');
    await vi.waitFor(() => expect(first?.child.exitCode).toBe(0), { timeout: 10_000 });
    const startup = await tryAcquireFileLease(fixture.startupLease);
    startup?.();
    expect(startup).toBeUndefined();
    await expect(fetch(fixture.origin + '/api/health', { signal: AbortSignal.timeout(1000) })).rejects.toThrow();
    const unexpectedLease = await tryAcquireFileLease(fixture.inUseLease(), 'exclusive');
    unexpectedLease?.();
    expect(unexpectedLease).toBeUndefined();
    const orphan = attemptRetirement(fixture);
    try { await vi.waitFor(() => expect(orphan.child.exitCode).toBe(21), { timeout: 10_000 }); }
    finally { await stopCli(orphan.child); }
    expect(() => process.kill(pid, 0)).not.toThrow();
    expect((await lstat(fixture.slot(), { bigint: true })).ino).toBe(inode);
    expect(await readFile(receiptPath, 'utf8')).toBe(newReceipt);
    expect(await readFile(fixture.pointer, 'utf8')).toBe(selectedRelease);
    expect(await fixture.events('candidate')).toHaveLength(1);
    expect(await fixture.retired()).toHaveLength(1);

    process.kill(pid, 'SIGTERM');
    trialPid = undefined;
    await vi.waitFor(async () => {
      const releaseTrial = await tryAcquireFileLease(fixture.inUseLease(), 'exclusive');
      expect(releaseTrial).toBeTypeOf('function');
      releaseTrial?.();
    }, { timeout: 8000 });
  } finally {
    if (trialPid !== undefined) {
      try { process.kill(trialPid, 'SIGTERM'); } catch { /* The fixture trial already exited. */ }
    }
    if (second) await stopCli(second.child);
    if (first) await stopCli(first.child);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

linux('disallows a late trial after its supervisor exits before granting startup', async () => {
  const fixture = await updateFixture();
  Object.assign(fixture.env, { UPDATE_FIXTURE_HANDOFF_GATE: '1' });
  const previous = fixture.startDaemon();
  let second: ReturnType<typeof fixture.startInstall> | undefined;
  let trialPid: number | undefined;
  try {
    await fixture.packageRecipe('healthy');
    await fixture.expectHealth(applicationVersion);
    expect((await fixture.apply()).status).toBe(202);
    await waitForEvent(fixture, 'handoff-wait');
    await fixture.flag('delay-trial-startup');
    second = fixture.startInstall();
    await waitForEvent(fixture, 'trial-before-startup-lease');
    const [pending] = await fixture.events('trial-before-startup-lease');
    trialPid = pending?.pid;
    if (!trialPid) throw new Error('The delayed trial did not start');
    await stopCli(second.child, 'SIGKILL');
    await fixture.flag('allow-handoff');
    await fixture.expectHealth(applicationVersion);
    await fixture.flag('allow-trial-startup');
    await waitForEvent(fixture, 'trial-bootstrap-exit');
    trialPid = undefined;
    expect(await fixture.events('candidate')).toEqual([]);
    await fixture.expectHealth(applicationVersion);
    await expect(lstat(fixture.pointer)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    if (trialPid !== undefined) {
      try { process.kill(trialPid, 'SIGTERM'); } catch { /* The fixture trial already exited. */ }
    }
    if (second) await stopCli(second.child);
    await stopCli(previous.child);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

linux('holds the managed slot while the Git askpass process is connected', async () => {
  const fixture = await updateFixture();
  let helper: ReturnType<typeof observeUpdateProcess> | undefined;
  let connection: Socket | undefined;
  const server = createServer({ allowHalfOpen: true }, socket => {
    connection = socket;
    socket.resume();
  });
  try {
    await seedReceipt(fixture);
    const packageRoot = await fixture.copyPreviousPackage(fixture.slot(), release);
    const pipe = path.join(fixture.root, 'credential.sock');
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(pipe, resolve);
    });
    helper = observeUpdateProcess([path.join(packageRoot, 'dist/service/external/git/askpass-client.mjs'), 'fixture prompt'], {
      ...fixture.env, HELPRA_ASKPASS_PIPE: pipe, HELPRA_ASKPASS_CAPABILITY: 'fixture-capability',
    });
    await vi.waitFor(() => expect(connection).toBeDefined(), { timeout: 5000 });
    const busy = await tryAcquireFileLease(fixture.inUseLease(), 'exclusive');
    busy?.();
    expect(busy).toBeUndefined();
    connection?.end('fixture response\n');
    await vi.waitFor(() => expect(helper?.child.exitCode).toBe(0), { timeout: 5000 });
    const available = await tryAcquireFileLease(fixture.inUseLease(), 'exclusive');
    available?.();
    expect(available).toBeTypeOf('function');
  } finally {
    connection?.destroy();
    if (helper) await stopCli(helper.child);
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(fixture.root, { recursive: true, force: true });
  }
});

linux('resumes the previous service after a stale handoff when there is no owner', async () => {
  const fixture = await updateFixture();
  try {
    await fixture.selectReceiptlessPrevious();
    await fixture.packageRecipe('healthy');
    const first = fixture.startInstall(true);
    try {
      await waitForEvent(fixture, 'handoff-wait');
      await rename(fixture.slot(), path.join(fixture.updates, 'moved-by-fixture'));
      await fixture.flag('allow-handoff');
      await fixture.expectHealth(selectedRelease);
      expect(await fixture.events('candidate')).toEqual([]);
      expect(await readFile(fixture.pointer, 'utf8')).toBe(selectedRelease);
      expect(await fixture.retired()).toEqual([]);
    } finally { await stopCli(first.child); }
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});

linux('publishes and retries with inherited Windows profile ACLs', async () => {
  const fixture = await updateFixture();
  await fixture.flag('simulate-windows');
  await fixture.packageRecipe('crash');
  const previous = fixture.startDaemon();
  try {
    await fixture.expectHealth(applicationVersion);
    await expect(lstat(fixture.slot())).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await fixture.apply()).status).toBe(202);
    await vi.waitFor(() => expect(previous.diagnostics).toContain('helpra_design_update_reverted'), { timeout: 10_000 });
    await fixture.expectHealth(applicationVersion);
    expect(await fixture.retired()).toHaveLength(1);
    await fixture.packageRecipe('healthy');
    expect((await fixture.apply()).status).toBe(202);
    await fixture.expectHealth(release);
    await vi.waitFor(async () => expect(await readFile(fixture.pointer, 'utf8')).toBe(release));
    expect(await fixture.events('npm')).toHaveLength(2);
    expect((await fixture.events('rename')).filter(event => event.destination !== 'active-version')).toEqual([
      expect.objectContaining({ source: expect.stringMatching(/^\.install-/u), destination: release, anchored: false }),
      expect.objectContaining({ source: release, destination: expect.stringMatching(/^\.retired-/u), anchored: false }),
      expect.objectContaining({ source: expect.stringMatching(/^\.install-/u), destination: release, anchored: false }),
    ]);
    expect(await fixture.events('acl')).toContainEqual(expect.objectContaining({ subject: 'application-updates', directory: true }));
    expect(await fixture.events('acl')).not.toContainEqual(expect.objectContaining({ subject: expect.not.stringMatching(/^application-updates$/u), directory: true }));
  } finally {
    await stopCli(previous.child);
    await rm(fixture.root, { recursive: true, force: true });
  }
});
