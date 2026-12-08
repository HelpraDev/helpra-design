import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { expect, test, vi } from 'vitest';
import { externalStateFiles } from '../../src/project/design-workspace.js';
import { initializeExternalAdmin } from '../../src/service/external/bootstrap.js';
import { migrations } from '../../src/service/external/migrations.js';
import { openExternalStore } from '../../src/service/external/store.js';
import { freePort, request, stopCli, writeAdminFixture } from '../fixtures/external-network.js';

const exec = promisify(execFile);
const installedVersionModule = pathToFileURL(fileURLToPath(new URL('../../dist/service/installed-application.js', import.meta.url))).href;
const launcher = `
  import { installApplicationUpdate } from ${JSON.stringify(installedVersionModule)};
  import path from 'node:path';
  const [root, version, ...args] = process.argv.slice(1);
  await installApplicationUpdate(path.join(root, 'state'), version, () => ({
    launch: { entry: 'cli', args },
    close: async () => { process.stdout.write('old-listeners-drained\\n'); },
  }));
`;

const crashingMigration = `
  import { DatabaseSync } from 'node:sqlite';
  import path from 'node:path';
  const state = process.argv[process.argv.indexOf('--state-dir') + 1];
  const database = new DatabaseSync(path.join(state, '${externalStateFiles.database}'));
  database.exec("PRAGMA wal_autocheckpoint = 0; BEGIN IMMEDIATE; ALTER TABLE roles ADD COLUMN trial_column TEXT; "
    + "UPDATE roles SET description = 'Trial release'; PRAGMA user_version = ${migrations.length + 1}; COMMIT;");
  process.stdout.write('candidate-committed-schema-${migrations.length + 1}\\n', () => process.exit(1));
`;

const healthyCandidate = `
  import { readFileSync, readdirSync } from 'node:fs';
  import path from 'node:path';
  if (process.argv.includes('--external')) {
    const state = process.argv[process.argv.indexOf('--state-dir') + 1];
    if (!readdirSync(path.join(state, 'application-updates')).some(entry => entry.startsWith('.database-snapshot-'))) {
      throw new Error('The updater started without a database snapshot');
    }
    process.stdout.write('candidate-observed-snapshot\\n');
  }
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  process.send({ event: 'application-ready', version });
  process.stdout.write('new-runtime-ready\\n');
  setInterval(() => {}, 1000);
`;

const npmFixture = `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const prefix = args[args.indexOf('--prefix') + 1];
const version = /^@helpra\\/design@(1\\.10\\.[012])$/.exec(args.at(-1))?.[1];
if (!prefix || !version || !args.includes('--ignore-scripts') || !args.includes('https://registry.npmjs.org')) process.exit(2);
const root = path.join(prefix, 'node_modules', '@helpra', 'design');
mkdirSync(path.join(root, 'bin'), { recursive: true });
writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@helpra/design', version }));
const good = ${JSON.stringify(healthyCandidate)};
const migration = ${JSON.stringify(crashingMigration)};
const code = version.endsWith('.0') ? good : version.endsWith('.2') ? migration : 'process.exitCode = 1;\\n';
writeFileSync(path.join(root, 'bin', 'helpra-design.mjs'), code);
`;

async function startInstaller(root: string, version: string, args: string[]) {
  const bin = path.join(root, 'bin');
  const state = path.join(root, 'state');
  const versions = path.join(state, 'application-updates');
  const marker = path.join(versions, 'active-version');
  await Promise.all([mkdir(bin), mkdir(state, { recursive: true, mode: 0o700 })]);
  await writeFile(path.join(bin, 'npm'), npmFixture, { mode: 0o700 });
  const child = spawn(process.execPath, ['--input-type=module', '--eval', launcher, '--', root, version, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CI: 'true', HELPRA_DESIGN_UPDATE_MODE: 'self_update',
      PATH: [bin, path.dirname(process.execPath), process.env.PATH ?? ''].join(path.delimiter) },
  });
  let output = '';
  let diagnostics = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += String(chunk); });
  child.stderr.setEncoding('utf8').on('data', chunk => { diagnostics += String(chunk); });
  return { child, versions, marker, get output() { return output; }, get diagnostics() { return diagnostics; } };
}

test.skipIf(process.platform === 'win32').each(['1.10.0', '1.10.1'] as const)(
  'installs %s in private state and selects it only when the replacement starts', async version => {
    const root = await mkdtemp(path.join(tmpdir(), 'helpra-app-install-'));
    const install = await startInstaller(root, version, ['start', '--state-dir', root, '--port', '0', '--preview-port', '0']);
    try {
      await vi.waitFor(() => expect(install.output).toContain('old-listeners-drained'), { timeout: 10_000 });
      if (version === '1.10.0') {
        await vi.waitFor(async () => expect(await readFile(install.marker, 'utf8')).toBe(version), { timeout: 10_000 });
        expect(install.output).toContain('new-runtime-ready');
      } else {
        await vi.waitFor(() => expect(install.output).toMatch(/"event":"ready","service":"helpra-design"/), { timeout: 10_000 });
        expect(install.diagnostics).toContain('helpra_design_update_reverted');
        await expect(readFile(install.marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      }
      expect(JSON.parse(await readFile(path.join(install.versions, version, 'node_modules/@helpra/design/package.json'), 'utf8'))).toEqual({ name: '@helpra/design', version });
    } finally {
      await stopCli(install.child);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === 'win32').each(['1.10.2', '1.10.0'] as const)(
  'protects the external SQLite state while starting candidate %s', async version => {
    const root = await mkdtemp(path.join(tmpdir(), 'helpra-app-database-'));
    const stateDir = path.join(root, 'state');
    const database = path.join(stateDir, externalStateFiles.database);
    const origin = 'https://design.example.test';
    const origins = { controlOrigin: origin, previewOrigin: 'https://preview.design.example.test', derivedPreview: true };
    let install: Awaited<ReturnType<typeof startInstaller>> | undefined;
    try {
      const [controlPort, previewPort] = await Promise.all([freePort(), freePort()]);
      const store = await openExternalStore({ mode: 'external', stateDir, origins });
      let instanceId: string;
      try {
        await store.configure({ origins, transport: { mode: 'proxy', controlPort, previewPort, trustProxyClientIp: false } });
        await initializeExternalAdmin(store, { adminFile: await writeAdminFixture(root), required: true, signal: new AbortController().signal });
        instanceId = (await store.readInstance()).instanceId;
      } finally { await store.close(); }
      // The pre-update database already has a committed change that only lives in the WAL.
      await exec(process.execPath, ['--input-type=module', '--eval', `
        import { DatabaseSync } from 'node:sqlite';
        const db = new DatabaseSync(process.argv[1]);
        db.exec("PRAGMA wal_autocheckpoint = 0; UPDATE roles SET description = 'Saved before update' WHERE role_id = 'designer';");
        process.exit(0);
      `, database]);
      expect((await stat(`${database}-wal`)).size).toBeGreaterThan(0);

      const running = await startInstaller(root, version, ['start', '--external', '--state-dir', stateDir]);
      install = running;
      if (version === '1.10.2') {
        await vi.waitFor(() => expect(running.output).toContain(`candidate-committed-schema-${migrations.length + 1}`), { timeout: 10_000 });
        await vi.waitFor(() => expect(running.output).toContain('"mode":"external"'), { timeout: 10_000 });
        expect(running.diagnostics).toContain('helpra_design_update_reverted');
        await expect(stat(running.marker)).rejects.toMatchObject({ code: 'ENOENT' });
        expect((await request(controlPort, { path: '/api/health', headers: { host: new URL(origin).host } })).status).toBe(200);
      } else {
        await vi.waitFor(async () => expect(await readFile(running.marker, 'utf8')).toBe(version), { timeout: 10_000 });
        expect(running.output).toContain('candidate-observed-snapshot');
      }

      const restored = new DatabaseSync(database, { readOnly: true });
      try {
        expect(restored.prepare('PRAGMA user_version').get()?.user_version).toBe(migrations.length);
        expect(restored.prepare('SELECT instance_id FROM instance WHERE singleton = 1').get()?.instance_id).toBe(instanceId);
        expect(restored.prepare("SELECT description FROM roles WHERE role_id = 'designer'").get()?.description).toBe('Saved before update');
        expect(restored.prepare("SELECT name FROM pragma_table_info('roles') WHERE name = 'trial_column'").get()).toBeUndefined();
      } finally { restored.close(); }
      await vi.waitFor(async () => expect((await readdir(running.versions)).some(entry => entry.startsWith('.database-snapshot-'))).toBe(false));
    } finally {
      if (install) await stopCli(install.child);
      await rm(root, { recursive: true, force: true });
    }
  },
);
