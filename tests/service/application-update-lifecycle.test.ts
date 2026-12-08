import { randomUUID } from 'node:crypto';
import { lstat, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { transpileModule, ModuleKind, ScriptTarget } from 'typescript';
import { expect, test, vi } from 'vitest';
import { tryAcquireFileLease } from '../../src/project/file-lease.js';
import { applicationVersion } from '../../src/service/application-update.js';
import { release, selectedRelease, observeUpdateProcess, updateFixture, installedModule } from '../fixtures/application-update.js';
import { request, stopCli, writeAdminFixture } from '../fixtures/external-network.js';

const onPosix = test.skipIf(process.platform === 'win32');

onPosix.each(['missing-css', 'missing-light-token', 'nested-missing', 'nested-conditional-missing', 'bad-export', 'tokens-symlink',
  'bin/helpra-design.mjs', 'dist/service/cli.js', 'dist/service/daemon-entry.js',
  'dist/service/application-slot-lease.js', 'dist/service/application-update-trial.js'])('rejects invalid runtime %s before stopping P', async defect => {
  const fixture = await updateFixture();
  if (defect === 'nested-conditional-missing') fixture.env.NODE_OPTIONS += ' --conditions=development';
  const previous = fixture.startDaemon();
  try {
    await fixture.packageRecipe('healthy', defect);
    await fixture.expectHealth(applicationVersion);
    expect((await fixture.apply()).status).toBe(202);
    await vi.waitFor(async () => {
      expect(await (await fixture.status()).json()).toMatchObject({ data: { phase: 'failed' } });
    }, { timeout: 8000 });
    await fixture.expectHealth(applicationVersion);
    expect((await fixture.events('npm'))).toHaveLength(1);
    expect(await fixture.events('candidate')).toEqual([]);
    expect(await fixture.events('rename')).toEqual([]);
    await expect(stat(fixture.slot())).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await stopCli(previous.child);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

onPosix.each(['array-export', 'conditional-export', 'noisy-preload'])('starts a trial using the real ESM resolver with %s', async scenario => {
  const fixture = await updateFixture();
  if (scenario === 'conditional-export') fixture.env.NODE_OPTIONS += ' --conditions=development';
  if (scenario === 'noisy-preload') await fixture.flag('noisy-preload');
  const previous = fixture.startDaemon();
  try {
    await fixture.packageRecipe('healthy', scenario);
    await fixture.expectHealth(applicationVersion);
    const response = await fixture.apply();
    expect(response.status, await response.text()).toBe(202);
    await fixture.expectHealth(release);
    await vi.waitFor(async () => expect(await readFile(fixture.pointer, 'utf8')).toBe(release));
    expect(await fixture.events('npm')).toHaveLength(1);
    expect(await fixture.events('ready')).toHaveLength(1);
  } finally {
    await stopCli(previous.child);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

onPosix.each([false, true])('reinstalls the same release on the next daemon apply (selected P = %s)', async selected => {
  const fixture = await updateFixture();
  const previousVersion = selected ? selectedRelease : applicationVersion;
  const originalPointer = selected ? selectedRelease : null;
  const pointer = () => readFile(fixture.pointer, 'utf8').catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  });
  if (selected) await fixture.selectReceiptlessPrevious();
  await fixture.flag('fail-unlink');
  await fixture.packageRecipe('crash');
  const previous = fixture.startDaemon();
  try {
    await fixture.expectHealth(previousVersion);
    expect((await fixture.apply()).status).toBe(202);
    await vi.waitFor(() => expect(previous.diagnostics).toContain('helpra_design_update_reverted'), { timeout: 10_000 });
    await fixture.expectHealth(previousVersion);
    expect(await pointer()).toBe(originalPointer);
    expect((await fixture.events('rename')).filter(event => event.destination === 'active-version')).toEqual([]);
    const [retired] = await fixture.retired();
    if (!retired) throw new Error('The failed installation was not retired');
    const [failed] = await fixture.events('candidate');
    expect(failed).toMatchObject({ selected: originalPointer, installId: expect.any(String) });
    expect(JSON.parse(await readFile(path.join(fixture.updates, retired, 'installation.json'), 'utf8'))).toMatchObject({ installId: failed?.installId });
    await expect(lstat(fixture.slot())).rejects.toMatchObject({ code: 'ENOENT' });

    await fixture.packageRecipe('gate', 'nested-healthy');
    expect((await fixture.apply()).status).toBe(202);
    await vi.waitFor(async () => expect(await fixture.events('candidate')).toHaveLength(2), { timeout: 10_000 });
    expect(await pointer()).toBe(originalPointer);
    await fixture.flag('allow-ready');
    await fixture.expectHealth(release);
    await vi.waitFor(async () => expect(await pointer()).toBe(release));
    const exclusive = await tryAcquireFileLease(fixture.inUseLease(), 'exclusive');
    exclusive?.();
    expect(exclusive).toBeUndefined();
    const startup = await tryAcquireFileLease(fixture.startupLease);
    startup?.();
    expect(startup).toBeTypeOf('function');
    const launches = await fixture.events('candidate');
    expect(launches[1]).toMatchObject({ selected: originalPointer, installId: expect.any(String) });
    expect(launches[1]?.installId).not.toBe(failed?.installId);
    expect(await fixture.events('npm')).toEqual([{ kind: 'npm', version: release }, { kind: 'npm', version: release }]);
    expect((await fixture.events()).filter(event => event.kind === 'ready' || event.destination === 'active-version')).toEqual([
      { kind: 'ready', installId: launches[1]?.installId, selected: originalPointer },
      expect.objectContaining({ kind: 'rename', destination: 'active-version' }),
    ]);
  } finally {
    await stopCli(previous.child);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

onPosix('redownloads after cold start despite failed cleanup', async () => {
  const fixture = await updateFixture();
  const previous = fixture.startDaemon();
  let restarted: ReturnType<typeof fixture.startDaemon> | undefined;
  try {
    await fixture.flag('fail-rename');
    await fixture.flag('fail-unlink');
    await fixture.packageRecipe('crash');
    await fixture.expectHealth(applicationVersion);
    expect((await fixture.apply()).status).toBe(202);
    await vi.waitFor(() => expect(previous.diagnostics).toContain('helpra_design_update_cache_cleanup_failed'), { timeout: 10_000 });
    await fixture.expectHealth(applicationVersion);
    const oldReceipt = JSON.parse(await readFile(path.join(fixture.slot(), 'installation.json'), 'utf8'));
    expect(oldReceipt).toMatchObject({ version: release, installId: expect.any(String) });
    expect(await fixture.events('unlink-receipt')).toEqual([]);
    expect(await fixture.retired()).toEqual([]);
    await stopCli(previous.child);
    await rm(path.join(fixture.root, 'fail-rename'));
    await fixture.packageRecipe('healthy');
    restarted = fixture.startDaemon();
    await fixture.expectHealth(applicationVersion);
    expect((await fixture.apply()).status).toBe(202);
    await fixture.expectHealth(release);
    await vi.waitFor(async () => expect(await readFile(fixture.pointer, 'utf8')).toBe(release));
    expect(await fixture.events('npm')).toHaveLength(2);
    const launches = await fixture.events('candidate');
    expect(launches).toHaveLength(2);
    expect(launches[0]?.installId).toBe(oldReceipt.installId);
    expect(launches[1]?.installId).not.toBe(oldReceipt.installId);
    const [retired] = await fixture.retired();
    expect(retired).toBeDefined();
    expect(JSON.parse(await readFile(path.join(fixture.updates, retired ?? '', 'installation.json'), 'utf8'))).toEqual(oldReceipt);
  } finally {
    if (restarted) await stopCli(restarted.child);
    await stopCli(previous.child);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

async function copyV1Launcher(fixture: Awaited<ReturnType<typeof updateFixture>>): Promise<string> {
  const v1 = await fixture.copyPreviousPackage(path.join(fixture.root, 'legacy'), '0.1.7');
  // Use the v0.1.7 sources for the launcher and its changed update dependencies.
  for (const name of ['service/application-update-entry', 'service/application-update', 'service/installed-application',
    'service/external/update-database', 'contracts/application-update']) {
    const source = await readFile(new URL(`../fixtures/application-update-v1/${name}.ts.txt`, import.meta.url), 'utf8');
    const compiled = transpileModule(source, { compilerOptions: { target: ScriptTarget.ESNext, module: ModuleKind.ESNext } });
    await writeFile(path.join(v1, 'dist', `${name}.js`), compiled.outputText);
  }
  return v1;
}

onPosix('protects a receiptless slot during a live v1 handoff before the daemon lease', async () => {
  const fixture = await updateFixture();
  let legacy: ReturnType<typeof observeUpdateProcess> | undefined;
  let previous: ReturnType<typeof fixture.startDaemon> | undefined;
  try {
    const v1 = await copyV1Launcher(fixture);
    await fixture.packageRecipe('gate');
    await fixture.seedTrialPackage();
    const receiptPath = path.join(fixture.slot(), 'installation.json');
    const original = await lstat(fixture.slot(), { bigint: true });
    legacy = observeUpdateProcess([path.join(v1, 'dist/service/application-update-entry.js'),
      fixture.updates, release, 'daemon', ...fixture.args], fixture.env);
    await vi.waitFor(async () => expect(await fixture.events('candidate')).toHaveLength(1), { timeout: 10_000 });
    previous = fixture.startDaemon();
    await fixture.expectHealth(applicationVersion);
    const attempt = await fixture.apply();
    expect(attempt.status).toBe(409);
    expect(await attempt.json()).toMatchObject({ error: {
      code: 'update_conflict', details: { reason: 'unverified_update_slot' },
      message: expect.stringContaining('application-updates in this instance\'s state directory'),
    } });
    await fixture.expectHealth(applicationVersion);
    expect((await lstat(fixture.slot(), { bigint: true })).ino).toBe(original.ino);
    await expect(lstat(receiptPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(fixture.pointer)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fixture.events('npm')).toHaveLength(1); // Only the setup write.
    expect(await fixture.events('rename')).toEqual([]);
  } finally {
    if (legacy) {
      const stopped = stopCli(legacy.child);
      await fixture.flag('allow-ready');
      await stopped;
    }
    if (previous) await stopCli(previous.child);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

onPosix('the managed release holds its own lease when v1 launches it through active-version', async () => {
  const fixture = await updateFixture();
  let launched: ReturnType<typeof observeUpdateProcess> | undefined;
  try {
    const v1 = await copyV1Launcher(fixture);
    await fixture.copyPreviousPackage(fixture.slot(), release);
    await writeFile(path.join(fixture.slot(), 'installation.json'),
      JSON.stringify({ schemaVersion: 1, version: release, installId: randomUUID() }), { mode: 0o600 });
    await writeFile(fixture.pointer, release, { mode: 0o600 });
    const installed = pathToFileURL(path.join(v1, 'dist/service/installed-application.js')).href;
    launched = observeUpdateProcess(['--input-type=module', '--eval', `
      import { startInstalledApplication } from ${JSON.stringify(installed)};
      const [state, ...args] = process.argv.slice(1);
      if (!await startInstalledApplication(state, 'self_update', { entry: 'daemon', args })) {
        throw new Error('The v1 launcher did not delegate to the selected release');
      }
    `, '--', fixture.state, ...fixture.args], fixture.env);
    await fixture.expectHealth(release);
    const exclusive = await tryAcquireFileLease(fixture.inUseLease(), 'exclusive');
    exclusive?.();
    expect(exclusive).toBeUndefined();
    expect(await fixture.events('npm')).toEqual([]);
  } finally {
    if (launched) await stopCli(launched.child);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

onPosix.each([false, true])('preserves a %s selected or executing installation', async selected => {
  const fixture = await updateFixture();
  try {
    const packageRoot = await fixture.copyPreviousPackage(fixture.slot(), release);
    const receipt = JSON.stringify({ schemaVersion: 1, version: release, installId: randomUUID() });
    const receiptPath = path.join(fixture.slot(), 'installation.json');
    await writeFile(receiptPath, receipt, { mode: 0o600 });
    if (selected) await writeFile(fixture.pointer, release, { mode: 0o600 });
    const module = selected ? installedModule : pathToFileURL(path.join(packageRoot, 'dist/service/installed-application.js')).href;
    const previous = observeUpdateProcess(['--input-type=module', '--eval', `
      import { prepareApplicationUpdate } from ${JSON.stringify(module)};
      const [directory, release] = process.argv.slice(1);
      try {
        const install = await prepareApplicationUpdate(directory, release, () => { throw new Error('drain'); });
        await install();
        process.exitCode = 3;
      } catch (error) { process.exitCode = error.details?.reason === 'unverified_update_slot' ? 0 : 2; }
    `, '--', fixture.state, release], fixture.env);
    try {
      await vi.waitFor(() => expect(previous.child.exitCode).toBe(0), { timeout: 8000 });
      expect(await fixture.events('rename')).toEqual([]);
      expect(await fixture.events('npm')).toEqual([]);
      expect(await readFile(receiptPath, 'utf8')).toBe(receipt);
      if (selected) expect(await readFile(fixture.pointer, 'utf8')).toBe(release);
    } finally { await stopCli(previous.child); }
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});

onPosix.each(['local', 'external'] as const)('bypasses invalid update storage on a cold Kubernetes %s start', async mode => {
  const fixture = await updateFixture();
  let previous: ReturnType<typeof fixture.startCli> | undefined;
  try {
    await writeFile(fixture.updates, 'The update directory is deliberately invalid.');
    await fixture.flag('trace-storage');
    const origin = 'https://design.example.test';
    previous = mode === 'local'
      ? fixture.startCli(['start', '--state-dir', fixture.root, '--port', String(fixture.controlPort), '--preview-port',
        String(fixture.previewPort), '--no-skills', '--update-mode=kubernetes'])
      : fixture.startCli(['start', '--external', '--state-dir', fixture.state, '--public-origin', origin, '--tls-mode', 'proxy',
        '--proxy-control-port', String(fixture.controlPort), '--proxy-preview-port', String(fixture.previewPort),
        '--bootstrap-admin-file', await writeAdminFixture(fixture.root), '--update-mode=kubernetes']);
    await vi.waitFor(() => expect(previous?.ready).toBe(true), { timeout: 12_000 });
    const health = await request(fixture.controlPort, { path: '/api/health',
      headers: mode === 'external' ? { host: new URL(origin).host } : {} });
    expect(health.status).toBe(200);
    expect(await fixture.events()).toEqual([]);
    expect(await readFile(fixture.updates, 'utf8')).toBe('The update directory is deliberately invalid.');
  } finally {
    if (previous) await stopCli(previous.child);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

onPosix('selects a receiptless legacy P on cold self-update startup', async () => {
  const fixture = await updateFixture();
  try {
    await fixture.selectReceiptlessPrevious();
    await fixture.flag('trace-storage');
    const previous = fixture.startDaemon();
    try {
      await fixture.expectHealth(selectedRelease);
      expect(await fixture.events('npm')).toEqual([]);
      await expect(lstat(path.join(fixture.slot(selectedRelease), 'installation.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await stopCli(previous.child); }
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});
