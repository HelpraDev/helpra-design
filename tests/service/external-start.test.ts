import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG_DIRECTORY, NATIVE_CATALOGS } from '../../src/publication/store.constants.js';
import { startOrJoinDaemon } from '../../src/service/daemon.js';
import { ensurePrivateDirectory } from '../../src/service/external/private-storage.js';
import { migrations } from '../../src/service/external/migrations.js';
import { openExternalStore } from '../../src/service/external/store.js';
import { createService } from '../../src/service/index.js';
import { copyExternalSnapshot } from './external-state-fixtures.js';

const bin = fileURLToPath(new URL('../../bin/helpra-design.mjs', import.meta.url));
const storeUrl = new URL('../../src/service/external/store.ts', import.meta.url).href;
const exec = promisify(execFile);
const fixtureSecrets = ['human', 'agent', 'publisher'].map(name => `fixture-${name}-${name.repeat(16)}`);
const registryContents = '{"fixture":"existing local registry"}';
let directory: string;
let env: NodeJS.ProcessEnv;
let legacy: string;
let stateDir: string;
let preload: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'helpra-external-start-'));
  legacy = path.join(directory, 'old-local');
  stateDir = path.join(directory, 'external state');
  const home = path.join(directory, 'home');
  env = {
    ...process.env, HOME: home, USERPROFILE: home, CI: 'true',
    HELPRA_DESIGN_HOME: legacy, DESIGN_STATE_DIR: legacy,
    DESIGN_CONTROL_ORIGIN: 'http://127.0.0.1:4310', DESIGN_PREVIEW_ORIGIN: 'http://127.0.0.1:4311',
    DESIGN_HUMAN_TOKEN: fixtureSecrets[0], DESIGN_AGENT_TOKEN: fixtureSecrets[1], DESIGN_PUBLISHER_TOKEN: fixtureSecrets[2],
  };
  await mkdir(legacy);
  await writeFile(path.join(legacy, 'registry.json'), registryContents);
  const listenerGuard = path.join(directory, 'guard.mjs');
  await writeFile(listenerGuard, `
    import { Server } from 'node:net';
    Server.prototype.listen = function () {
      process.stdout.write('unexpected-listener\\n');
      throw new Error('external startup opened a listener');
    };
  `);
  preload = pathToFileURL(listenerGuard).href;
});

afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

async function cliFailure(args: string[], code: string) {
  try {
    await exec(process.execPath, ['--import', preload, bin, ...args], { env, timeout: 45_000 });
  } catch (error) {
    expect(error).toMatchObject({ code: 1, stdout: '' });
    if (!(error instanceof Error) || !('stderr' in error) || typeof error.stderr !== 'string') throw error;
    expect(JSON.parse(error.stderr.trim().split('\n').at(-1) ?? '')).toEqual({ ok: false, error: { code, message: expect.any(String) } });
    for (const value of [...fixtureSecrets, directory, '127.0.0.1:4310', '127.0.0.1:4311', 'hidden@example.test']) {
      expect(error.stderr).not.toContain(value);
    }
    return;
  }
  throw new Error('Expected external startup to report a failure');
}

async function assertLegacyUntouched() {
  expect(await readdir(legacy)).toEqual(['registry.json']);
  expect(await readFile(path.join(legacy, 'registry.json'), 'utf8')).toBe(registryContents);
}

async function publicationEnvironment(): Promise<void> {
  const store = path.join(directory, 'publication');
  const projects = (['business', 'works'] as const).map(catalogId => ({
    catalogId, projectId: NATIVE_CATALOGS[catalogId].projectId, rootPath: path.join(store, CATALOG_DIRECTORY, catalogId),
  }));
  await Promise.all(projects.map(project => mkdir(project.rootPath, { recursive: true })));
  const human = path.join(directory, 'human-token.txt');
  const agent = path.join(directory, 'agent-token.txt');
  const registry = path.join(directory, 'publication-projects.json');
  await Promise.all([
    writeFile(human, fixtureSecrets[0] ?? ''), writeFile(agent, fixtureSecrets[1] ?? ''),
    writeFile(registry, JSON.stringify({ schemaVersion: 1, projects })),
  ]);
  Object.assign(env, {
    DESIGN_STATE_DIR: stateDir, DESIGN_STORE_ROOT: store, DESIGN_BIND_HOST: '127.0.0.1',
    DESIGN_CONTROL_PORT: '44310', DESIGN_PREVIEW_PORT: '44311',
    DESIGN_CONTROL_ORIGIN: 'https://design.example.test', DESIGN_PREVIEW_ORIGIN: 'https://preview.example.test',
    DESIGN_HUMAN_TOKEN_FILE: human, DESIGN_MCP_TOKEN_FILE: agent,
    DESIGN_PROJECTS_FILE: registry, DESIGN_PUBLICATION_FILE: path.join(store, 'publication.json'),
  });
}

async function kill(child: ChildProcess) {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  }
}

describe('isolated external start', () => {
  it('uses separate default state for the short command and does not open data routes', async () => {
    await cliFailure(['--external'], 'external_setup_incomplete');
    const defaults = path.join(directory, 'home', '.helpra', 'design-external', 'state', 'external');
    expect((await stat(path.join(defaults, 'design.sqlite'))).isFile()).toBe(true);
    expect((await readdir(defaults)).sort()).toEqual(['design.sqlite', 'instance-lease.sqlite', 'instance.initialized']);
    await assertLegacyUntouched();
  });

  it('uses explicit state and persists both configured hosts for start --external', async () => {
    await cliFailure(['start', '--external', '--state-dir', stateDir,
      '--public-origin', 'https://design.example.test', '--preview-origin', 'https://preview.example.test'], 'external_setup_incomplete');
    const store = await openExternalStore({ mode: 'external', stateDir });
    try {
      expect(await store.readInstance()).toMatchObject({
        controlOrigin: 'https://design.example.test', previewOrigin: 'https://preview.example.test', tlsMode: null,
      });
    } finally { await store.close(); }
    await assertLegacyUntouched();
  });

  it.each([
    ['--external', '--mode', 'remote'],
    ['--external', '--mode=publication'],
    ['--external', '--public-origin', 'https://hidden@example.test'],
    ['--external', '--public-origin', 'https://design.example.test', '--preview-origin', 'http://192.168.1.1'],
    ['--public-origin', 'https://design.example.test'],
    ['mcp', '--external'],
  ])('rejects mixed startup arguments %j before creating state', async (...args) => {
    await cliFailure([...args, '--state-dir', stateDir], 'invalid_input');
    await expect(stat(stateDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await assertLegacyUntouched();
  });

  it('refuses state directories inside a legacy registry, Git worktree or export spool', async () => {
    const gitRoot = path.join(directory, 'git');
    await mkdir(gitRoot);
    await writeFile(path.join(gitRoot, '.git'), 'gitdir: synthetic-git-directory\n');
    const spool = path.join(directory, 'spool');
    env.DESIGN_SOURCE_EXPORT_DIR = spool;
    for (const parent of [legacy, gitRoot, spool]) {
      const nested = path.join(parent, 'external');
      await cliFailure(['--external', '--state-dir', nested], 'external_state_conflict');
      await expect(stat(nested)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    await assertLegacyUntouched();
  });

  it('leaves existing external state untouched when local, remote and publication try to start there', async () => {
    await cliFailure(['--external', '--state-dir', stateDir], 'external_setup_incomplete');
    const entries = (await readdir(stateDir)).sort();
    const database = path.join(stateDir, 'design.sqlite');
    const original = await readFile(database);

    await cliFailure(['start', '--state-dir', stateDir, '--port', '0', '--preview-port', '0'], 'external_state_conflict');
    await cliFailure(['start', '--mode', 'remote', '--state-dir', stateDir, '--allow-private-http-origins',
      '--preview-origin', 'http://localhost:4311', '--port', '0', '--preview-port', '0'], 'external_state_conflict');
    await publicationEnvironment();
    await cliFailure(['start', '--mode', 'publication'], 'external_state_conflict');

    expect((await readdir(stateDir)).sort()).toEqual(entries);
    expect(await readFile(database)).toEqual(original);
    env.DESIGN_STATE_DIR = legacy;
    await cliFailure(['--external', '--state-dir', stateDir], 'external_setup_incomplete');
  });

  it('blocks alternate paths into external state and checks before touching daemon leases', async () => {
    await cliFailure(['--external', '--state-dir', stateDir], 'external_setup_incomplete');
    // Simulate an instance created by the original W1 code.
    await rm(path.join(stateDir, 'instance.initialized'), { force: true });
    const entries = (await readdir(stateDir)).sort();
    const alias = path.join(directory, 'external-alias');
    await symlink(stateDir, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await cliFailure(['start', '--state-dir', path.join(alias, 'nested')], 'external_state_conflict');
    const unrelated = path.join(directory, 'unused');
    await expect(createService({ stateDir: unrelated, registryDir: alias, controlPort: 0, previewPort: 0 })
      .then(service => service.close())).rejects.toMatchObject({ code: 'external_state_conflict' });
    await expect(startOrJoinDaemon(path.join(alias, 'daemon.lock'), { stateDir: unrelated, controlPort: 0, previewPort: 0 })
      .then(result => result.owned?.close())).rejects.toMatchObject({ code: 'external_state_conflict' });
    expect((await readdir(stateDir)).sort()).toEqual(entries);
    await expect(stat(unrelated)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps a restored external database reserved before a lease or initialized marker exists', async () => {
    await cliFailure(['--external', '--state-dir', stateDir, '--public-origin', 'https://design.example.test'], 'external_setup_incomplete');
    const source = await openExternalStore({ mode: 'external', stateDir });
    const expected = await source.readInstance().finally(() => source.close());
    const restoredRoot = path.join(directory, 'restored');
    const restoredDir = path.join(restoredRoot, 'external');
    await mkdir(restoredRoot);
    await ensurePrivateDirectory(restoredDir);
    const restoredFilename = path.join(restoredDir, 'design.sqlite');
    await copyFile(path.join(stateDir, 'design.sqlite'), restoredFilename);
    const restoredBytes = await readFile(restoredFilename);
    expect(await readdir(restoredDir)).toEqual(['design.sqlite']);

    for (const selected of [restoredDir, restoredRoot]) {
      await cliFailure(['start', '--state-dir', selected, '--port', '0', '--preview-port', '0'], 'external_state_conflict');
    }
    expect(await readdir(restoredRoot)).toEqual(['external']);
    expect(await readdir(restoredDir)).toEqual(['design.sqlite']);
    expect(await readFile(restoredFilename)).toEqual(restoredBytes);
    const restored = await openExternalStore({ mode: 'external', stateDir: restoredDir });
    try { expect(await restored.readInstance()).toEqual(expected); }
    finally { await restored.close(); }
  });

  it.each(['backups', 'instance.initialized'] as const)('reserves damaged external state when only %s survives', async preserved => {
    await cliFailure(['--external', '--state-dir', stateDir], 'external_setup_incomplete');
    if (preserved === 'backups') await copyExternalSnapshot(stateDir, migrations.length);
    for (const entry of await readdir(stateDir)) {
      if (entry !== preserved) await rm(path.join(stateDir, entry), { recursive: true });
    }
    await cliFailure(['start', '--state-dir', stateDir], 'external_state_conflict');
    await cliFailure(['--external', '--state-dir', stateDir], 'external_recovery_required');
    expect(await readdir(stateDir)).toEqual([preserved]);
  });

  it('grants the lease to one process and recovers the same state after abrupt exit', async () => {
    const held = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
      const { openExternalStore } = await import(process.argv[1]);
      const store = await openExternalStore({ mode: 'external', stateDir: process.argv[2] });
      console.log(JSON.stringify(await store.readInstance()));
    `, storeUrl, stateDir], { env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const lines = createInterface({ input: held.stdout });
    try {
      const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(30_000) });
      expect(typeof line).toBe('string');
      const initial: unknown = JSON.parse(line);
      expect(initial).toMatchObject({ instanceId: expect.any(String), configVersion: 1 });
      expect((await stat(path.join(stateDir, 'design.sqlite-wal'))).size).toBeGreaterThan(0);
      await cliFailure(['start', '--external', '--state-dir', stateDir], 'external_instance_busy');
      await kill(held);
      await cliFailure(['--external', '--state-dir', stateDir], 'external_setup_incomplete');
      const reopened = await openExternalStore({ mode: 'external', stateDir });
      try { expect(await reopened.readInstance()).toEqual(initial); }
      finally { await reopened.close(); }
      await assertLegacyUntouched();
    } finally { lines.close(); await kill(held); }
  });
});
