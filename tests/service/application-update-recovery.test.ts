import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { tryAcquireFileLease } from '../../src/project/file-lease.js';
import { applicationVersion } from '../../src/service/application-update.js';
import { release, selectedRelease, updateFixture } from '../fixtures/application-update.js';
import { stopCli } from '../fixtures/external-network.js';

const onPosix = test.skipIf(process.platform === 'win32');
type Fixture = Awaited<ReturnType<typeof updateFixture>>;

async function recoveryFixture(): Promise<Fixture> {
  const fixture = await updateFixture();
  Object.assign(fixture.env, { UPDATE_FIXTURE_HANDOFF_GATE: '1' });
  await fixture.packageRecipe('healthy');
  return fixture;
}

const previewOrigin = (fixture: Fixture) => 'http://127.0.0.1:' + fixture.previewPort;

async function waitForClosedService(fixture: Fixture, version = applicationVersion): Promise<void> {
  await fixture.expectHealth(version);
  expect((await fixture.apply()).status).toBe(202);
  await vi.waitFor(async () => expect(await fixture.events('handoff-wait')).toHaveLength(1), { timeout: 10_000 });
  await expect(fetch(fixture.origin + '/api/health', { signal: AbortSignal.timeout(1000) })).rejects.toThrow();
  await expect(fetch(previewOrigin(fixture), { signal: AbortSignal.timeout(1000) })).rejects.toThrow();
}

async function expectPrevious(fixture: Fixture, version = applicationVersion): Promise<void> {
  await fixture.expectHealth(version);
  const health = await fetch(fixture.origin + '/api/health');
  expect(await health.json()).toMatchObject({
    controlOrigin: fixture.origin,
    previewOrigin: previewOrigin(fixture),
  });
  expect((await fetch(previewOrigin(fixture), { signal: AbortSignal.timeout(1000) })).status).toBe(404);
}

onPosix('recovers the previous listeners when the entire update directory disappears after close', async () => {
  const fixture = await recoveryFixture();
  const previous = fixture.startDaemon();
  const moved = path.join(fixture.state, 'moved-updates');
  try {
    await waitForClosedService(fixture);
    const receipt = await readFile(path.join(fixture.slot(), 'installation.json'), 'utf8');
    await rename(fixture.updates, moved);
    await fixture.flag('allow-handoff');

    await expectPrevious(fixture);
    expect(previous.diagnostics).toContain('helpra_design_update_storage_unavailable');
    await expect(lstat(fixture.updates)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(path.join(moved, release, 'installation.json'), 'utf8')).toBe(receipt);
    expect(await fixture.events('candidate')).toEqual([]);
    expect(await fixture.events('rename')).not.toContainEqual(expect.objectContaining({ source: release }));
  } finally {
    await stopCli(previous.child);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

onPosix.each([
  ['directory', 'storage_unavailable'],
  ['replaced directory', 'storage_unavailable'],
  ['lease', 'install_lease_unavailable'],
  ['invalid pointer permissions', 'handoff_unverified'],
  ['candidate', 'storage_unavailable'],
  ['snapshot', 'storage_unavailable'],
  ['selection', 'selection_failed'],
] as const)('recovers after a pre-activation failure at %s without retiring the installation', async (fault, diagnostic) => {
  const fixture = await recoveryFixture();
  // Keep P inside the update directory for the pointer case. The exact package
  // that closed must restart even though its selected-version file is unreadable.
  const previousVersion = fault === 'invalid pointer permissions' ? selectedRelease : applicationVersion;
  if (previousVersion === selectedRelease) await fixture.selectReceiptlessPrevious();
  const previous = fixture.startDaemon();
  try {
    await waitForClosedService(fixture, previousVersion);
    const moved = path.join(fixture.state, 'moved-updates');
    const slot = await lstat(fixture.slot(), { bigint: true });
    const receipt = await readFile(path.join(fixture.slot(), 'installation.json'), 'utf8');
    if (fault === 'replaced directory') {
      await rename(fixture.updates, moved);
      await mkdir(fixture.updates, { mode: 0o700 });
      await writeFile(fixture.pointer, 'replacement directory sentinel', { mode: 0o600 });
    } else if (fault === 'invalid pointer permissions') {
      await chmod(fixture.pointer, 0o644);
    } else {
      await fixture.flag('fail-handoff-' + fault);
    }
    await fixture.flag('allow-handoff');

    await expectPrevious(fixture, previousVersion);
    expect(previous.diagnostics).toContain('helpra_design_update_' + diagnostic);
    expect(previous.diagnostics).not.toContain('helpra_design_update_reverted');
    const preservedSlot = fault === 'replaced directory' ? path.join(moved, release) : fixture.slot();
    expect((await lstat(preservedSlot, { bigint: true })).ino).toBe(slot.ino);
    expect(await readFile(path.join(preservedSlot, 'installation.json'), 'utf8')).toBe(receipt);
    expect(await fixture.retired()).toEqual([]);
    expect(await fixture.events('candidate')).toHaveLength(fault === 'selection' ? 1 : 0);
    if (fault === 'replaced directory') {
      expect(await readFile(fixture.pointer, 'utf8')).toBe('replacement directory sentinel');
      await expect(lstat(path.join(fixture.updates, 'install.lease'))).rejects.toMatchObject({ code: 'ENOENT' });
    } else if (fault === 'invalid pointer permissions') {
      expect(await readFile(fixture.pointer, 'utf8')).toBe(selectedRelease);
      expect((await lstat(fixture.pointer)).mode & 0o777).toBe(0o644);
    } else {
      expect(await fixture.events('handoff-storage-error')).toEqual([expect.objectContaining({ fault })]);
      await expect(lstat(fixture.pointer)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  } finally {
    await stopCli(previous.child);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

onPosix.each(['installer', 'selection'] as const)('keeps the handoff running after %s cleanup fails', async phase => {
  const fixture = await recoveryFixture();
  if (phase === 'installer') await fixture.flag('fail-installer-close');
  const previous = fixture.startDaemon();
  try {
    await waitForClosedService(fixture);
    if (phase === 'selection') await fixture.flag('fail-handoff-selection-cleanup');
    await fixture.flag('allow-handoff');
    const diagnostic = phase === 'installer' ? 'storage_cleanup_failed' : 'selection_cleanup_failed';
    await vi.waitFor(() => expect(previous.diagnostics).toContain('helpra_design_update_' + diagnostic), { timeout: 10_000 });
    await fixture.expectHealth(release);
    await vi.waitFor(async () => expect(await readFile(fixture.pointer, 'utf8')).toBe(release));
    if (phase === 'installer') expect(await fixture.events('installer-storage-close-error')).toHaveLength(1);
    expect(await fixture.events('candidate')).toHaveLength(1);
    expect(await fixture.retired()).toEqual([]);
  } finally {
    await stopCli(previous.child);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

onPosix('recovers even when closing the rejected handoff storage fails', async () => {
  const fixture = await recoveryFixture();
  const previous = fixture.startDaemon();
  try {
    await waitForClosedService(fixture);
    await fixture.flag('fail-handoff-lease');
    await fixture.flag('fail-handoff-close');
    await fixture.flag('allow-handoff');
    await expectPrevious(fixture);
    expect(previous.diagnostics).toContain('helpra_design_update_install_lease_unavailable');
    expect(previous.diagnostics).toContain('helpra_design_update_storage_cleanup_failed');
    expect(await fixture.events('handoff-storage-error')).toEqual([
      expect.objectContaining({ fault: 'lease' }), expect.objectContaining({ fault: 'close' }),
    ]);
    expect(await fixture.retired()).toEqual([]);
    expect(await fixture.events('candidate')).toEqual([]);
  } finally {
    await stopCli(previous.child);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

onPosix('refuses to restore the service into a different state directory after close', async () => {
  const fixture = await recoveryFixture();
  const previous = fixture.startDaemon();
  try {
    await waitForClosedService(fixture);
    await rename(fixture.state, fixture.state + '-moved');
    await mkdir(fixture.state, { mode: 0o700 });
    await fixture.flag('allow-handoff');

    await vi.waitFor(() => expect(previous.child.exitCode).toBe(1), { timeout: 10_000 });
    await expect(fetch(fixture.origin + '/api/health', { signal: AbortSignal.timeout(1000) })).rejects.toThrow();
    await expect(lstat(fixture.startupLease)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fixture.events('candidate')).toEqual([]);
  } finally {
    await stopCli(previous.child);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

onPosix('does not launch the previous listeners when another startup owns the instance', async () => {
  const fixture = await recoveryFixture();
  const previous = fixture.startDaemon();
  let releaseStartup: (() => void) | undefined;
  try {
    await waitForClosedService(fixture);
    releaseStartup = await tryAcquireFileLease(fixture.startupLease);
    expect(releaseStartup).toBeTypeOf('function');
    await rename(fixture.updates, path.join(fixture.state, 'moved-updates'));
    await fixture.flag('allow-handoff');

    await vi.waitFor(() => expect(previous.child.exitCode).toBe(0), { timeout: 10_000 });
    expect(previous.diagnostics).toContain('helpra_design_update_storage_unavailable');
    await expect(fetch(fixture.origin + '/api/health', { signal: AbortSignal.timeout(1000) })).rejects.toThrow();
    expect(await fixture.events('candidate')).toEqual([]);
  } finally {
    releaseStartup?.();
    await stopCli(previous.child);
    await rm(fixture.root, { recursive: true, force: true });
  }
});
