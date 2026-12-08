import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, link, mkdtemp, readFile, readdir, rm, stat, symlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureDatabase, migrateDatabase, migrations } from '../../src/service/external/migrations.js';
import { configureInstance, seedInstance } from '../../src/service/external/instance.js';
import { openExternalStore } from '../../src/service/external/store.js';
import { createPrivateFile, ensurePrivateDirectory } from '../../src/service/external/private-storage.js';
import { admin, cli, controlHost, freePort, launchCli, makeTestAuthority, request, stopCli, writeAdminFixture } from '../fixtures/external-network.js';

const exec = promisify(execFile);
let directory: string;
let stateDir: string;
let databaseFile: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'helpra-external-bootstrap-'));
  stateDir = path.join(directory, 'state');
  databaseFile = path.join(stateDir, 'design.sqlite');
});
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

const adminInit = (filename: string) => ['admin', 'init', '--state-dir', stateDir, '--bootstrap-admin-file', filename];

async function failed(args: string[], code: string) {
  try { await exec(process.execPath, [cli, ...args]); }
  catch (error) {
    if (!(error instanceof Error && 'stderr' in error && typeof error.stderr === 'string')) throw error;
    expect(error).toMatchObject({ code: 1, stdout: '' });
    expect(error.stderr).not.toContain(admin.password);
    expect(error.stderr).not.toContain(admin.email);
    expect(error.stderr).not.toContain(directory);
    expect(JSON.parse(error.stderr.trim()).error.code).toBe(code);
    return;
  }
  throw new Error('Bootstrap unexpectedly succeeded.');
}

function query<T>(read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(databaseFile);
  try { return read(db); } finally { db.close(); }
}

function expectSingleAdmin() {
  query(db => {
    expect(db.prepare('SELECT name, email_key, global_role, default_project_role, password_record FROM users').all()).toEqual([
      { name: admin.name, email_key: admin.email, global_role: 'Admin', default_project_role: null,
        password_record: expect.stringMatching(/^scrypt\$v1\$131072\$8\$1\$/) },
    ]);
    expect(db.prepare(`
      SELECT e.action, e.project_key, e.entity_kind, e.entity_id, e.actor_id, e.at,
             i.admin_bootstrapped_at, i.instance_id, u.id FROM project_events e CROSS JOIN instance i CROSS JOIN users u
    `).all()).toEqual([{ action: 'instance_bootstrapped', project_key: null, entity_kind: 'instance',
      entity_id: expect.any(String), actor_id: expect.any(String), at: expect.any(Number),
      admin_bootstrapped_at: expect.any(Number), instance_id: expect.any(String), id: expect.any(String) }]);
    const row = db.prepare('SELECT e.entity_id = i.instance_id AS target_ok, e.actor_id = u.id AS actor_ok, e.at = i.admin_bootstrapped_at AS time_ok FROM project_events e CROSS JOIN instance i CROSS JOIN users u').get();
    expect(row).toEqual({ target_ok: 1, actor_ok: 1, time_ok: 1 });
  });
}

describe('first external Admin', () => {
  it.runIf(process.platform !== 'win32')('rejects unsafe files and creates the first Admin once', async () => {
    const file = await writeAdminFixture(directory);
    await chmod(file, 0o644);
    await failed(adminInit(file), 'external_admin_file');
    await chmod(file, 0o600);
    const alias = path.join(directory, 'link.json');
    await symlink(file, alias);
    await failed(adminInit(alias), 'external_admin_file');
    const hardLink = path.join(directory, 'hard.json');
    await link(file, hardLink);
    await failed(adminInit(file), 'external_admin_file');
    await rm(hardLink);
    const result = await exec(process.execPath, [cli, ...adminInit(file)]);
    expect(JSON.parse(result.stdout)).toMatchObject({ event: 'instance_bootstrapped' });
    expectSingleAdmin();
    expect(await readFile(file, 'utf8')).toBe(JSON.stringify(admin));
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    await failed(adminInit(file), 'external_admin_exists');
    expectSingleAdmin();
    query(db => db.exec('DELETE FROM project_events; DELETE FROM users;'));
    await failed(adminInit(file), 'external_admin_exists');
    expect(query(db => db.prepare('SELECT COUNT(*) AS n FROM users').get())).toEqual({ n: 0 });
  });

  it('serializes competing starts and keeps the same Admin across restart', async () => {
    const file = await writeAdminFixture(directory);
    const children = await Promise.allSettled([1, 2].map(() => exec(process.execPath, [cli, ...adminInit(file)])));
    expect(children.filter(child => child.status === 'fulfilled')).toHaveLength(1);
    const failure = children.find(child => child.status === 'rejected');
    expect(failure?.reason.stderr).toMatch(/external_(instance_busy|admin_exists)/);
    expectSingleAdmin();
    await failed(adminInit(file), 'external_admin_exists');
    expectSingleAdmin();
  });

  it('rolls back the user and latch if the audit write fails and can be retried', async () => {
    const file = await writeAdminFixture(directory);
    const store = await openExternalStore({ mode: 'external', stateDir });
    await store.close();
    query(db => db.exec(`
      CREATE TRIGGER fail_audit BEFORE INSERT ON project_events BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;
    `));
    await failed(adminInit(file), 'external_store_unavailable');
    query(db => {
      expect(db.prepare('SELECT admin_bootstrapped_at FROM instance').get()).toEqual({ admin_bootstrapped_at: null });
      expect(db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 0 });
      db.exec('DROP TRIGGER fail_audit;');
    });
    await exec(process.execPath, [cli, ...adminInit(file)]);
    expectSingleAdmin();
  });

  it('migrates W1 state in place with a verified schema-1 snapshot', async () => {
    await ensurePrivateDirectory(stateDir);
    await createPrivateFile(databaseFile);
    const v1 = migrations.slice(0, 1);
    const origins = { controlOrigin: `https://${controlHost}`, previewOrigin: `https://preview.${controlHost}`, derivedPreview: true };
    const db = new DatabaseSync(databaseFile);
    let prior: string | number | bigint | Uint8Array | null | undefined;
    try {
      configureDatabase(db, { source: v1 });
      await migrateDatabase(db, { filename: databaseFile, backupDir: path.join(stateDir, 'backups'),
        seed: () => seedInstance(db), configure: () => configureInstance(db, origins) }, v1);
      prior = db.prepare('SELECT instance_id FROM instance').get()?.instance_id;
    } finally { db.close(); }
    const file = await writeAdminFixture(directory);
    await exec(process.execPath, [cli, ...adminInit(file)]);
    expectSingleAdmin();
    expect(query(db => db.prepare('SELECT instance_id, control_origin FROM instance').get())).toEqual({
      instance_id: prior, control_origin: origins.controlOrigin,
    });
    expect(await readdir(path.join(stateDir, 'backups'))).toEqual([expect.stringMatching(/^schema-1-/)]);
  });

  it('waits for the Admin before listening and skips the bootstrap file on unattended restarts', async () => {
    const [controlPort, previewPort] = await Promise.all([freePort(), freePort()]);
    const host = 'design.example.test';
    const args = ['--external', '--state-dir', stateDir, '--public-origin', `https://${host}`,
      '--tls-mode', 'proxy', '--proxy-control-port', String(controlPort), '--proxy-preview-port', String(previewPort)];
    await failed(args, 'external_admin_required');
    await expect(request(controlPort, { headers: { host } })).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    const file = await writeAdminFixture(directory);
    const unattended = [...args, '--bootstrap-admin-file', file];
    const occupied = createServer();
    await new Promise<void>((resolve, reject) => occupied.once('error', reject).listen(previewPort, '127.0.0.1', resolve));
    try {
      await failed(unattended, 'external_listener_unavailable');
      expectSingleAdmin();
    } finally { await new Promise<void>(resolve => occupied.close(() => resolve())); }
    const first = await launchCli(unattended);
    await stopCli(first);
    expect(first.exitCode).toBe(0);
    for (const keepFile of [true, false]) {
      if (!keepFile) await rm(file);
      const next = await launchCli(unattended);
      try {
        expect((await request(controlPort, { path: '/api/health', headers: { host } })).status).toBe(200);
        expectSingleAdmin();
      } finally { await stopCli(next); }
    }
    await failed(adminInit(file), 'external_admin_exists');
  });

  it.runIf(process.platform === 'linux')('runs the TTY wizard, masks passwords and resumes after interrupt', async () => {
    const authority = await makeTestAuthority(directory);
    const leaf = await authority.issue();
    const origin = `https://${controlHost}:${await freePort()}`;
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    const command = [process.execPath, cli, '--external', '--state-dir', stateDir].map(quote).join(' ');
    function openWizard() {
      const child = spawn('script', ['-q', '-e', '-c', command, '/dev/null'], { stdio: ['pipe', 'pipe', 'pipe'] });
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
      const shown = (prompt: string) => vi.waitFor(() => expect(output).toContain(prompt), { timeout: 8000 });
      return {
        child, shown, output: () => output,
        async answer(prompt: string, input: string) { await shown(prompt); child.stdin.write(input); },
      };
    }
    const { child, answer, output } = openWizard();
    try {
      await answer('Public HTTPS origin:', origin + '\r');
      await answer('Preview HTTPS origin', '\r');
      await answer('TLS (proxy / pem / acme)', 'pem\r');
      await answer('Certificate chain PEM:', leaf.cert + '\r');
      await answer('Private key PEM:', leaf.key + '\r');
      await answer('First Admin email:', admin.email + '\r');
      await answer('First Admin name:', admin.name + '\r');
      await answer('First Admin password', admin.password + '\r');
      const exited = once(child, 'exit');
      await answer('Repeat password:', '\x03');
      await exited;
      expect(output()).toContain('external_setup_interrupted');
      expect(output()).not.toContain(admin.password);
      expect(query(db => db.prepare('SELECT COUNT(*) AS n FROM users').get())).toEqual({ n: 0 });
    } finally { await stopCli(child); }

    const resumed = openWizard();
    try {
      await resumed.answer('First Admin email:', admin.email + '\r');
      await resumed.answer('First Admin name:', admin.name + '\r');
      await resumed.answer('First Admin password', admin.password + '\r');
      await resumed.answer('Repeat password:', admin.password + '\r');
      await resumed.shown('"event":"ready"');
      expect(resumed.output()).not.toContain(admin.password);
      expectSingleAdmin();
      const url = new URL(origin);
      expect((await request(Number(url.port), { ca: authority.ca, servername: controlHost, path: '/api/health', headers: { host: url.host } })).status)
        .toBe(200);
    } finally { await stopCli(resumed.child); }
    const next = await launchCli(['--external', '--state-dir', stateDir]);
    await stopCli(next);
    expectSingleAdmin();
  });
});
