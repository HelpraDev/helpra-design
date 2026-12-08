import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmod, copyFile, link, mkdir, mkdtemp, readFile, readdir, rm, stat, truncate, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseExternalStart } from '../../src/service/external/config.js';
import { readInstance, seedInstance } from '../../src/service/external/instance.js';
import { configureDatabase, migrateDatabase, migrations } from '../../src/service/external/migrations.js';
import { browserSecret } from '../../src/service/external/csrf.js';
import { AccountSecrets } from '../../src/service/external/account-secrets.js';
import { externalKeySource } from '../../src/service/external/integrations/keyring.js';
import { createPrivateFile, ensurePrivateDirectory } from '../../src/service/external/private-storage.js';
import { EXTERNAL_QUEUE_LIMIT, openExternalStore } from '../../src/service/external/store.js';
import { secretDigest } from '../../src/service/external/sessions.js';
import { copyExternalSnapshot } from './external-state-fixtures.js';
import { ExternalCatalog } from '../../src/service/external/catalog.js';
import { ResourceOwners } from '../../src/service/external/resource-owner.js';
import type { Subject } from '../../src/service/external/subjects.js';
import { ProjectWorkspace } from '../../src/project/workspace.js';
import { credentialScopes } from '../../src/contracts/external-credentials.js';
import { DesignError } from '../../src/contracts/common.js';

let directory: string;
let stateDir: string;
let filename: string;
let backupDir: string;
const origin = 'https://design.example.test';
const preview = 'https://frames.example.test';
const nextVersion = migrations.length + 1;

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'helpra-external-store-'));
  stateDir = path.join(directory, 'state');
  filename = path.join(stateDir, 'design.sqlite');
  backupDir = path.join(stateDir, 'backups');
});

afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

async function initialize(...args: string[]) {
  const config = parseExternalStart(['--external', '--state-dir', stateDir, ...args]);
  const store = await openExternalStore(config);
  try { return await store.readInstance(); }
  finally { await store.close(); }
}

function execute(sql: string): void {
  const database = new DatabaseSync(filename);
  try { database.exec(sql); } finally { database.close(); }
}

describe('external Sqlite store', () => {
  it('persists one instance and pins normalized origins across opens', async () => {
    const initial = await initialize();
    expect(initial).toMatchObject({ controlOrigin: null, previewOrigin: null, tlsMode: null, adminBootstrappedAt: null, configVersion: 1 });
    const configured = await initialize('--public-origin', origin.toUpperCase() + '/', '--preview-origin', preview);
    expect(configured).toEqual({ ...initial, controlOrigin: origin, previewOrigin: preview, configVersion: 2 });
    expect(await initialize('--public-origin', origin)).toEqual(configured);
    await expect(initialize('--public-origin', origin, '--preview-origin', 'https://other.example.test'))
      .rejects.toMatchObject({ code: 'external_origin_conflict' });
    expect(await initialize()).toEqual(configured);
    await expect(stat(backupDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('opens its worker connection with WAL, FK enforcement, FULL sync and a busy timeout', async () => {
    const store = await openExternalStore({ mode: 'external', stateDir });
    try {
      const database = new DatabaseSync(filename);
      try {
        expect(database.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal');
        configureDatabase(database);
        expect(database.prepare('PRAGMA foreign_keys').get()?.foreign_keys).toBe(1);
        expect(database.prepare('PRAGMA synchronous').get()?.synchronous).toBe(2);
        expect(database.prepare('PRAGMA busy_timeout').get()?.timeout).toBeGreaterThan(0);
        expect(database.prepare('SELECT name FROM sqlite_schema WHERE type = ? ORDER BY name').all('table').map(row => row.name))
          .toEqual(['artboard_states', 'auth_limits', 'bridge_installations', 'bridge_sessions', 'bridge_targets', 'browser_sessions', 'canvas_task_fences',
            'design_system_reservations', 'design_systems', 'device_codes', 'device_grants', 'dispatch_receipts', 'email_changes',
            'git_bindings', 'git_import_receipts', 'git_jobs', 'git_profiles', 'git_seed_reservations', 'git_system_incoming', 'git_system_sources',
            'git_system_ui_exclusions', 'git_ui_binding_edits', 'git_ui_library_sources', 'git_ui_preview_pins', 'instance', 'invitations', 'mail_outbox',
            'oauth_codes', 'oauth_requests', 'oauth_tokens', 'operation_receipts', 'personal_tokens', 'preview_asset_leases', 'preview_lease_clock', 'project_copies', 'project_events',
            'project_members', 'projects', 'resource_grants', 'roles', 'schema_migrations', 'secret_values', 'smtp_config', 'source_intents',
            'source_workflow_resets', 'system_ui_library_versions', 'target_selections', 'trash_entries', 'ui_state', 'user_recents', 'users', 'workflow_imports', 'workflow_statuses']);
        expect(() => database.prepare('INSERT INTO instance (singleton, instance_id) VALUES (?, ?)').run(2, 'fixture')).toThrow();
      } finally { database.close(); }
      if (process.platform !== 'win32') {
        for (const writable of [filename, `${filename}-wal`, `${filename}-shm`, path.join(stateDir, 'instance-lease.sqlite')]) {
          expect((await stat(writable)).mode & 0o777).toBe(0o600);
        }
      }
    } finally { await store.close(); }
  });

  it('bounds requests, drains admitted work on close and lets a new worker acquire the lease', async () => {
    const store = await openExternalStore({ mode: 'external', stateDir });
    try {
      const admitted = Array.from({ length: EXTERNAL_QUEUE_LIMIT }, () => store.readInstance());
      await expect(store.readInstance()).rejects.toMatchObject({ code: 'external_queue_full' });
      const closed = store.close();
      const instances = await Promise.all(admitted);
      await closed;
      expect(new Set(instances.map(instance => instance.instanceId)).size).toBe(1);
      await expect(store.readInstance()).rejects.toMatchObject({ code: 'external_store_unavailable' });
      expect(await initialize()).toEqual(instances[0]);
    } finally { await store.close(); }
  });

  it.each([31, 32, 33])('upgrades v%s and retires grants issued without a monotonic clock', async version => {
    await ensurePrivateDirectory(stateDir);
    await createPrivateFile(filename);
    const source = migrations.slice(0, version);
    const database = new DatabaseSync(filename);
    const userId = randomUUID(), digest = 'f'.repeat(64), now = Date.now();
    let instanceId: string;
    try {
      configureDatabase(database, { source });
      await migrateDatabase(database, { filename, backupDir, seed: () => seedInstance(database), configure: () => {} }, source);
      instanceId = readInstance(database).instanceId;
      database.prepare(`INSERT INTO users (id, name, email_display, email_key, password_record, global_role, created_at)
        VALUES (?, 'Admin', 'migration@example.test', 'migration@example.test', 'fixture', 'Admin', ?)`).run(userId, now);
      database.prepare(`INSERT INTO resource_grants (digest, owner_id, credential_ref, credential_kind, audience, auth_epoch, access_kind,
        resource_id, operation, revision, expires_at) VALUES (?, ?, 'session', 'browser', 'http', 1, 'render', 'render', 'design_render', 'revision', ?)`)
        .run(digest, userId, now + 180_000);
    } finally { database.close(); }
    const store = await openExternalStore({ mode: 'external', stateDir });
    try {
      expect(await store.readInstance()).toMatchObject({ instanceId });
      expect(await store.access({ action: 'readPreviewGrant', digest, clock: { boot: randomUUID(), wall: now, uptime: 5000 } })).toBe('expired');
    } finally { await store.close(); }
    const upgraded = new DatabaseSync(filename, { readOnly: true });
    try {
      expect(upgraded.prepare('PRAGMA user_version').get()?.user_version).toBe(migrations.length);
      expect(upgraded.prepare('PRAGMA quick_check').get()?.quick_check).toBe('ok');
      expect(upgraded.prepare('SELECT preview_deadline FROM resource_grants WHERE digest = ?').get(digest)?.preview_deadline).toBe(0);
    } finally { upgraded.close(); }
    expect(await readdir(backupDir)).toContainEqual(expect.stringMatching(new RegExp('^schema-' + version + '-')));
  });

  it.each([19, 26])('preserves an in-flight v%s Message-ID and upgrades sent mail without fabricating an encrypted link', async (version) => {
    await ensurePrivateDirectory(stateDir);
    await createPrivateFile(filename);
    const previousMigrations = migrations.slice(0, version);
    const actorId = randomUUID();
    const id = randomUUID();
    const mailId = randomUUID();
    const retryId = randomUUID();
    const occupiedId = randomUUID();
    const legacyMessageId = `<${retryId}@helpra-design.local>`;
    const token = browserSecret();
    const now = Date.now();
    const email = 'legacy-invite@example.test';
    const previous = new DatabaseSync(filename);
    try {
      configureDatabase(previous, { source: previousMigrations });
      await migrateDatabase(previous, { filename, backupDir, seed: () => seedInstance(previous),
        configure: () => { readInstance(previous); } }, previousMigrations);
      previous.prepare(`INSERT INTO users (id, name, email_display, email_key, password_record, global_role, created_at)
        VALUES (?, 'Admin', 'sender@example.test', 'sender@example.test', 'fixture', 'Admin', ?)`).run(actorId, now);
      previous.prepare(`INSERT INTO invitations (id, token_digest, creator_id, bound_email_key, bound_email_display,
        global_role, default_role, created_at, expires_at) VALUES (?, ?, ?, ?, ?, 'Member', 'designer', ?, ?)`)
        .run(id, secretDigest(token), actorId, email, email, now, now + 60_000);
      previous.prepare(`INSERT INTO mail_outbox (id, purpose, subject_ref, recipient, message_key, transport_version,
        state, next_at, expires_at) VALUES (?, 'invitation', ?, ?, ?, 1, 'sent', ?, ?)`)
        .run(mailId, id, email, `<${mailId}@helpra-design.local>`, now, now + 60_000);
      await createPrivateFile(path.join(stateDir, 'account-master.key'), randomBytes(32).toString('base64url'));
      const key = await externalKeySource(previous, stateDir)(false);
      if (!key) throw new Error('Missing fixture key.');
      const secrets = new AccountSecrets(key);
      const envelope = secrets.protect({
        id: retryId, purpose: 'email_changed', subjectRef: actorId, recipient: email, transportVersion: 1,
      }, 'email_changed');
      previous.prepare(`INSERT INTO mail_outbox (id, purpose, subject_ref, recipient, envelope, message_key,
        transport_version, state, attempts, next_at, expires_at) VALUES (?, 'email_changed', ?, ?, ?, ?, 1, 'queued', 1, ?, ?)`)
        .run(retryId, actorId, email, envelope, legacyMessageId, now - 1, now + 60_000);
      const occupiedToken = browserSecret();
      const occupiedEmail = 'sender@example.test';
      previous.prepare(`INSERT INTO invitations (id, token_digest, creator_id, bound_email_key, bound_email_display,
        global_role, default_role, created_at, expires_at) VALUES (?, ?, ?, ?, ?, 'Member', 'designer', ?, ?)`)
        .run(occupiedId, secretDigest(occupiedToken), actorId, occupiedEmail, occupiedEmail, now, now + 60_000);
      const cancelledId = randomUUID();
      const cancelledEnvelope = secrets.protect({ id: cancelledId, purpose: 'invitation', subjectRef: occupiedId,
        recipient: occupiedEmail, transportVersion: 1 }, `${origin}/invite#${occupiedToken}`);
      previous.prepare(`INSERT INTO mail_outbox (id, purpose, subject_ref, recipient, envelope, message_key,
        transport_version, next_at, expires_at) VALUES (?, 'invitation', ?, ?, ?, ?, 1, ?, ?)`)
        .run(cancelledId, occupiedId, occupiedEmail, cancelledEnvelope, `<${cancelledId}@helpra-design.local>`, now, now + 60_000);
    } finally { previous.close(); }
    const store = await openExternalStore({ mode: 'external', stateDir });
    try {
      const migrated = new DatabaseSync(filename, { readOnly: true });
      try {
        expect(migrated.prepare('SELECT revoked_at FROM invitations WHERE id = ?').get(occupiedId))
          .toEqual({ revoked_at: expect.any(Number) });
        expect(migrated.prepare('SELECT state, envelope FROM mail_outbox WHERE subject_ref = ?').get(occupiedId))
          .toEqual({ state: 'cancelled', envelope: null });
      } finally { migrated.close(); }
      expect(await store.account({ action: 'inspectInvitation', digest: secretDigest(token), now })).toMatchObject({ email });
      const list = () => store.account({ action: 'listInvitations', offset: 0, now });
      expect((await list()).items).toMatchObject([{ id, version: 1, linkVersion: 1 }]);
      const retry = { action: 'retryInvitation' as const, id, actorId, version: 1, now, origin, mailVersion: 1 };
      expect(await store.account(retry)).toBe('rotation_required');
      expect(await store.account({ ...retry, token })).toBe('queued');
      expect((await list()).items).toMatchObject([{ id, version: 2, linkVersion: 1 }]);
      expect(await store.account({ action: 'claimMail', now, transportVersion: 1 }))
        .toMatchObject({ id: retryId, attempt: 2, messageId: legacyMessageId, messageKey: legacyMessageId });
      expect(await store.account({ action: 'checkMailClaim', id: retryId, attempt: 2, now, messageId: legacyMessageId })).toBe(true);
      expect(await store.account({ action: 'checkMailClaim', id: retryId, attempt: 2, now,
        messageId: `<${retryId}@example.test>` })).toBe(false);
      expect(await store.account({ action: 'claimMail', now, transportVersion: 1 }))
        .toMatchObject({ content: `${origin}/invite#${token}`, messageKey: expect.not.stringContaining(mailId) });
    } finally { await store.close(); }
  });

  it('migrates W2 accounts, sessions and foreign keys to configurable roles', async () => {
    await ensurePrivateDirectory(stateDir);
    await createPrivateFile(filename);
    const v2 = migrations.slice(0, 2);
    const member = randomUUID();
    const digest = 'b'.repeat(64);
    const now = Date.now();
    const previous = new DatabaseSync(filename);
    try {
      configureDatabase(previous, { source: v2 });
      await migrateDatabase(previous, { filename, backupDir, seed: () => seedInstance(previous),
        configure: () => { readInstance(previous); } }, v2);
      previous.prepare(`INSERT INTO users (id, name, email_display, email_key, password_record, global_role, default_project_role, created_at)
        VALUES (?, 'Member', 'member@example.test', 'member@example.test', 'fixture', 'Member', 'Developer', ?)`).run(member, now);
      previous.prepare(`INSERT INTO browser_sessions(digest, user_id, epoch, csrf_secret, created_at, last_used_at, idle_expires_at, expires_at)
        VALUES (?, ?, 1, 'fixture', ?, ?, ?, ?)`).run(digest, member, now, now, now + 60_000, now + 100_000);
    } finally { previous.close(); }
    const store = await openExternalStore({ mode: 'external', stateDir });
    try {
      expect(await store.access({ action: 'readBrowserPrincipal', digest, now })).toMatchObject({
        user: { id: member, globalRole: 'Member' }, defaultRole: { roleId: 'developer', permissions: ['comments.read', 'comments.write'] },
      });
      const current = new DatabaseSync(filename);
      try {
        expect(current.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        expect(current.prepare('PRAGMA foreign_key_list(users)').all()).toEqual([
          expect.objectContaining({ table: 'roles', from: 'default_project_role', to: 'role_id' }),
        ]);
      } finally { current.close(); }
      expect((await readdir(backupDir)).some(name => name.startsWith('schema-2-'))).toBe(true);
    } finally { await store.close(); }
  });

  it.each([
    ['available', false, undefined],
    ['retired', false, undefined],
    ['retired', true, undefined],
    ['missing canvas', false, undefined],
    ['missing canvas', true, undefined],
    ...(['source_conflict', 'ENOENT', 'missing_reference'] as const).flatMap(code => [
      [`topology read error ${code}`, false, code] as const,
      [`topology read error ${code}`, true, code] as const,
    ]),
  ] as const)('handles Recents with %s (single candidate %s)', async (latest, onlyCandidate, errorCode) => {
    await ensurePrivateDirectory(stateDir);
    await createPrivateFile(filename);
    const previousMigrations = migrations.filter(migration => migration.version < 13);
    const userId = randomUUID();
    const [keyA, keyB, keyC] = [randomUUID(), randomUUID(), randomUUID()];
    const oldVisit = { kind: 'canvas', workingCopyId: 'copy-a', canvasId: 'canvas-a',
      projectName: 'Project', canvasName: 'A', openedAt: '2026-01-01T00:00:00.000Z' } as const;
    const newVisit = { ...oldVisit, workingCopyId: 'copy-b', canvasId: 'canvas-b', canvasName: 'B',
      openedAt: '2026-01-02T00:00:00.000Z' } as const;
    const otherVisit = { ...oldVisit, workingCopyId: 'copy-c', projectId: 'second-project', projectName: 'Second project',
      canvasId: 'canvas-c', canvasName: 'C', openedAt: '2026-01-01T12:00:00.000Z' } as const;
    const system = { kind: 'design_system', systemId: 'system', name: 'Design', openedAt: '2026-01-01T01:00:00.000Z' } as const;
    const db = new DatabaseSync(filename);
    try {
      configureDatabase(db, { source: previousMigrations });
      await migrateDatabase(db, { filename, backupDir, seed: () => seedInstance(db),
        configure: () => { readInstance(db); } }, previousMigrations);
      db.prepare(`INSERT INTO users(id, name, email_display, email_key, password_record, global_role, created_at)
        VALUES (?, 'Admin', 'recent@example.test', 'recent@example.test', 'fixture', 'Admin', 1)`).run(userId);
      db.exec(`INSERT INTO projects(project_key, name) VALUES ('${keyA}', 'Project'), ('${keyB}', 'Project'), ('${keyC}', 'Second project');
        INSERT INTO project_copies(wc_id, project_key, portable_project_id, managed_locator)
        VALUES ('copy-a', '${keyA}', 'project', 'projects/a'), ('copy-b', '${keyB}', 'project', 'projects/b'),
          ('copy-c', '${keyC}', 'second-project', 'projects/c');`);
      if (latest === 'retired') db.exec("UPDATE project_copies SET retired_at = 10 WHERE wc_id = 'copy-b'");
      const insert = db.prepare('INSERT INTO user_recents(user_id, scope, target, value, opened_at) VALUES (?, ?, ?, ?, ?)');
      for (const item of onlyCandidate ? [newVisit] : [oldVisit, newVisit, otherVisit]) {
        insert.run(userId, item.workingCopyId, item.canvasId, JSON.stringify(item), Date.parse(item.openedAt));
      }
      if (!onlyCandidate) {
        insert.run(userId, 'design-system', system.systemId, JSON.stringify(system), Date.parse(system.openedAt));
        insert.run(userId, 'copy-b', 'broken-canvas', '{', Date.parse(newVisit.openedAt) + 1);
        insert.run(userId, 'design-system', 'broken-system', 'unknown', Date.parse(newVisit.openedAt) + 2);
        insert.run(userId, 'copy-b', 'invalid-date', JSON.stringify({ ...newVisit, openedAt: 'invalid' }), Date.parse(newVisit.openedAt) + 3);
      }
    } finally { db.close(); }

    const store = await openExternalStore({ mode: 'external', stateDir });
    const workspace = new ProjectWorkspace({ stateDir });
    try {
      const previous = { ...newVisit, projectId: 'project' };
      const initial = { ...oldVisit, projectId: 'project' };
      const stored = onlyCandidate ? [previous] : [previous, otherVisit, system, initial];
      expect(await store.access({ action: 'readRecents', userId })).toEqual(stored);
      vi.spyOn(workspace, 'listWorkingCopies').mockResolvedValue([
        { workingCopyId: 'copy-a', projectId: 'project', rootPath: path.join(stateDir, 'projects/a'), lastOpenedAt: oldVisit.openedAt },
        { workingCopyId: 'copy-b', projectId: 'project', rootPath: path.join(stateDir, 'projects/b'), lastOpenedAt: newVisit.openedAt },
        { workingCopyId: 'copy-c', projectId: 'second-project', rootPath: path.join(stateDir, 'projects/c'), lastOpenedAt: otherVisit.openedAt },
      ]);
      const failure = errorCode === 'ENOENT'
        ? Object.assign(new Error('A descriptor disappeared during the read'), { code: errorCode })
        : errorCode ? new DesignError(errorCode, 'Catalog changed during the read') : undefined;
      let readError = failure;
      vi.spyOn(workspace, 'summarizeProjectCatalog').mockImplementation(async id => {
        if (id === 'copy-b' && readError) throw readError;
        const visit = id === 'copy-a' ? initial : id === 'copy-b' ? previous : otherVisit;
        return {
          manifest: { schemaVersion: 1, projectId: visit.projectId, name: visit.projectName, designSystem: 'design-system/system.json',
            components: 'components', canvases: [], sourceRoots: [], assetRoots: [] },
          canvases: id === 'copy-b' && latest === 'missing canvas' ? [] : [
            { id: visit.canvasId, name: visit.canvasName, pageCount: 1, artboardCount: 1, pendingApprovalCount: 0 },
          ],
          pendingApprovalCount: 0, selectableIds: new Set(), pageIds: new Set(), pagesById: new Map(),
        };
      });
      const owners = new ResourceOwners(store, workspace);
      const subject: Subject = { userId, name: 'Admin', globalRole: 'Admin', kind: 'human', credentialKind: 'browser',
        credentialId: 'fixture', authEpoch: 1, audience: 'http', channel: 'http', tabKey: 'default', scopes: credentialScopes };
      const catalog = new ExternalCatalog(workspace, store, owners);
      const index = await owners.index(subject);
      if (onlyCandidate) {
        if (errorCode === 'missing_reference') {
          await expect(catalog.recents(subject, index)).rejects.toMatchObject({ code: 'source_conflict', cause: failure });
        } else if (failure) await expect(catalog.recents(subject, index)).rejects.toBe(failure);
        else await expect(catalog.recents(subject, index)).resolves.toEqual({ items: [] });
        expect(await store.access({ action: 'readRecents', userId })).toEqual(stored);
        if (failure) {
          readError = undefined;
          expect(await catalog.recents(subject, index)).toMatchObject({ items: [previous] });
        }
        return;
      }
      expect(await catalog.recents(subject, index)).toMatchObject({
        items: latest === 'available' ? [previous, otherVisit] : [otherVisit, initial],
      });
      if (failure) {
        expect(await store.access({ action: 'readRecents', userId })).toEqual(stored);
        readError = undefined;
        expect(await catalog.recents(subject, index)).toMatchObject({ items: [previous, otherVisit] });
      }
      const value = { ...oldVisit, projectId: 'project', openedAt: '2026-01-03T00:00:00.000Z' };
      const other = { ...otherVisit, openedAt: value.openedAt };
      await store.access({ action: 'touchRecent', userId, value });
      await store.access({ action: 'touchRecent', userId, value: other });
      expect(await store.access({ action: 'readRecents', userId })).toEqual([other, value, previous, system]);
      await store.access({ action: 'touchRecent', userId, value });
      expect(await store.access({ action: 'readRecents', userId })).toEqual([value, other, previous, system]);
      expect(await catalog.recents(subject, index)).toMatchObject({ items: [value, other] });
    } finally { await workspace.close(); await store.close(); }
  });

  it.each([
    ['a substituted checksum', `UPDATE schema_migrations SET checksum = '${'0'.repeat(64)}'`],
    ['a newer user_version', `PRAGMA user_version = ${nextVersion}`],
    ['an inconsistent empty version', 'PRAGMA user_version = 0'],
    ['a missing ledger', 'DROP TABLE schema_migrations'],
  ])('refuses %s without replacing the history or taking another backup', async (_, sql) => {
    await initialize();
    execute(sql);
    const before = await readFile(filename);
    await expect(initialize()).rejects.toMatchObject({ code: 'external_schema_incompatible' });
    expect(await readFile(filename)).toEqual(before);
    await expect(stat(backupDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a busy database even after acquiring the instance lease', async () => {
    await initialize();
    const database = new DatabaseSync(filename);
    try {
      database.exec('BEGIN IMMEDIATE');
      await expect(initialize()).rejects.toMatchObject({ code: 'external_store_busy' });
    } finally { database.close(); }
    await expect(initialize()).resolves.toBeDefined();
  });

  it('refuses corrupt database bytes', async () => {
    await initialize();
    await writeFile(filename, 'synthetic corrupt database');
    await expect(initialize()).rejects.toMatchObject({ code: 'external_store_unavailable' });
  });

  it.each(['missing file', 'zero bytes', 'empty SQLite schema', 'missing instance table', 'missing instance row'] as const)(
    'requires recovery for an initialized database with %s and surviving backups', async damage => {
      await initialize('--public-origin', origin);
      const backup = await copyExternalSnapshot(stateDir, 1);
      // A snapshot of a committed schema is enough to refuse reinitialization.
      await rm(path.join(stateDir, 'instance.initialized'), { force: true });
      if (damage === 'missing file') await unlink(filename);
      else if (damage === 'zero bytes') await truncate(filename, 0);
      else if (damage === 'empty SQLite schema') {
        await truncate(filename, 0);
        execute('VACUUM');
      } else {
        execute(damage === 'missing instance table' ? 'DROP TABLE instance' : 'DELETE FROM instance');
      }
      const bytes = damage === 'missing file' ? undefined : await readFile(filename);
      for (const args of [[], ['--public-origin', 'https://different.example.test']]) {
        await expect(initialize(...args)).rejects.toMatchObject({ code: 'external_recovery_required', message: expect.stringMatching(/restore/i) });
      }
      expect(await readdir(backupDir)).toEqual([backup]);
      if (bytes) expect(await readFile(filename)).toEqual(bytes);
      else await expect(stat(filename)).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it('requires recovery if only the initialized marker survives', async () => {
    await initialize('--public-origin', origin);
    await unlink(filename);
    await expect(initialize('--public-origin', origin)).rejects.toMatchObject({ code: 'external_recovery_required' });
    expect((await stat(path.join(stateDir, 'instance.initialized'))).isFile()).toBe(true);
    await expect(stat(filename)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses read-only and hard-linked DB files', async () => {
    await initialize();
    await chmod(filename, 0o400);
    try {
      await expect(initialize()).rejects.toMatchObject({ code: 'external_storage_unsafe' });
    } finally { await chmod(filename, 0o600); }
    await link(filename, path.join(directory, 'linked.sqlite'));
    await expect(initialize()).rejects.toMatchObject({ code: 'external_storage_unsafe' });
  });

  it.skipIf(process.platform === 'win32')('refuses publicly accessible state or DB permissions', async () => {
    await initialize();
    await chmod(filename, 0o644);
    await expect(initialize()).rejects.toMatchObject({ code: 'external_storage_unsafe' });
    expect((await stat(filename)).mode & 0o777).toBe(0o644);
    await chmod(filename, 0o600);
    await chmod(stateDir, 0o755);
    await expect(initialize()).rejects.toMatchObject({ code: 'external_storage_unsafe' });
    expect((await stat(stateDir)).mode & 0o777).toBe(0o755);
  });

  it.runIf(process.platform === 'win32')('refuses an existing state directory with an inherited DACL', async () => {
    await mkdir(stateDir);
    await expect(initialize()).rejects.toMatchObject({ code: 'external_storage_unsafe' });
    expect(await readdir(stateDir)).toEqual([]);
  });

  it('upgrades a schema 5 GitLab profile with no previously confirmed token scope', async () => {
    await ensurePrivateDirectory(stateDir);
    await createPrivateFile(filename);
    const previous = migrations.slice(0, 5);
    const profileId = randomUUID();
    const database = new DatabaseSync(filename);
    try {
      configureDatabase(database, { source: previous });
      await migrateDatabase(database, {
        filename, backupDir, seed: () => seedInstance(database), configure: () => { readInstance(database); },
      }, previous);
      database.prepare(`
        INSERT INTO secret_values(id, purpose, kid, nonce, ciphertext, auth_tag, version)
        VALUES (?, 'git_profile', 'fixture', zeroblob(12), zeroblob(1), zeroblob(16), 1)
      `).run(profileId);
      database.prepare(`
        INSERT INTO git_profiles(id, label, provider, base_origin, secret_id, verification_state, account)
        VALUES (?, 'Saved GitLab', 'gitlab', 'https://gitlab.example.test', ?, 'verified', 'fixture')
      `).run(profileId, profileId);
    } finally { database.close(); }
    const store = await openExternalStore({ mode: 'external', stateDir });
    try {
      expect(await store.integration({ action: 'readGitProfile', id: profileId })).toMatchObject({
        label: 'Saved GitLab', verification: 'verified', tokenPermission: null, hasSecret: true, version: 1,
      });
    } finally { await store.close(); }
  });

  it('recovers the published base of legacy first snapshots without moving an external project base backward', async () => {
    await ensurePrivateDirectory(stateDir);
    await createPrivateFile(filename);
    const previous = migrations.slice(0, 16);
    const profile = randomUUID();
    const originalBase = 'a'.repeat(40);
    const published = 'b'.repeat(40);
    const advanced = 'c'.repeat(40);
    const database = new DatabaseSync(filename);
    try {
      configureDatabase(database, { source: previous });
      await migrateDatabase(database, {
        filename, backupDir, seed: () => seedInstance(database), configure: () => { readInstance(database); },
      }, previous);
      database.prepare(`INSERT INTO secret_values(id, purpose, kid, nonce, ciphertext, auth_tag, version)
        VALUES (?, 'git_profile', 'fixture', zeroblob(12), zeroblob(1), zeroblob(16), 1)`).run(profile);
      database.prepare(`INSERT INTO git_profiles(id, label, provider, base_origin, secret_id, verification_state)
        VALUES (?, 'Fixture Git', 'gitlab', 'https://gitlab.example.test', ?, 'verified')`).run(profile, profile);
      database.prepare(`INSERT INTO git_system_sources(system_id, profile_id, repository_id, repository_path, branch, subdir, oid, initial_create, last_commit_oid)
        VALUES ('fixture-system', ?, '1', 'team/design', 'main', 'system', ?, 1, ?)`).run(profile, originalBase, published);
      for (const [name, base, revision] of [['Local project', originalBase, null], ['External project', advanced, 'fixture-revision']] as const) {
        const key = randomUUID();
        database.prepare('INSERT INTO projects(project_key, name) VALUES (?, ?)').run(key, name);
        database.prepare(`INSERT INTO git_bindings(project_key, profile_id, provider, base_origin, provider_repo_id,
          repository_path, branch, subdir, expected_remote_oid, version, last_commit_oid, synced_revision, initial_create)
          VALUES (?, ?, 'gitlab', 'https://gitlab.example.test', '1', 'team/design', 'main', ?, ?, 2, ?, ?, 1)`)
          .run(key, profile, name, base, published, revision);
      }
    } finally { database.close(); }
    const store = await openExternalStore({ mode: 'external', stateDir });
    try {
      expect(await store.integration({ action: 'readInitialSource', kind: 'system', targetId: 'fixture-system' }))
        .toMatchObject({ expectedRemoteOid: published, lastCommitOid: published });
      const migrated = new DatabaseSync(filename, { readOnly: true });
      try {
        expect(migrated.prepare('SELECT expected_remote_oid AS oid FROM git_bindings ORDER BY subdir').all())
          .toEqual([{ oid: advanced }, { oid: published }]);
      } finally { migrated.close(); }
    } finally { await store.close(); }
  });

  it('leaves the current schema intact when the pre-migration backup cannot be prepared', async () => {
    await initialize('--public-origin', origin);
    const database = new DatabaseSync(filename);
    try {
      const upgrade = [...migrations, { version: nextVersion, sql: 'CREATE TABLE fixture_upgrade (id INTEGER PRIMARY KEY) STRICT;' }];
      configureDatabase(database, { source: upgrade });
      const blocked = path.join(stateDir, 'blocked-backup');
      await writeFile(blocked, 'fixture', { mode: 0o600 });
      await expect(migrateDatabase(database, {
        filename, backupDir: blocked, seed: () => seedInstance(database), configure: () => { readInstance(database); },
      }, upgrade)).rejects.toMatchObject({ code: 'external_storage_unsafe' });
      expect(database.prepare('PRAGMA user_version').get()?.user_version).toBe(migrations.length);
      expect(database.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get('fixture_upgrade')).toBeUndefined();
    } finally { database.close(); }
  });

  it('can retry a rolled-back first migration with a schema-zero snapshot from an older build', async () => {
    await ensurePrivateDirectory(stateDir);
    await createPrivateFile(filename);
    const database = new DatabaseSync(filename);
    try {
      configureDatabase(database);
      await expect(migrateDatabase(database, {
        filename, backupDir, seed: () => seedInstance(database), configure: () => {
          readInstance(database);
          throw new Error('fixture first setup rollback');
        },
      })).rejects.toThrow('fixture first setup rollback');
      expect(database.prepare('PRAGMA user_version').get()?.user_version).toBe(0);
      expect(database.prepare('SELECT name FROM sqlite_schema').all()).toEqual([]);
    } finally { database.close(); }

    await expect(stat(path.join(stateDir, 'instance.initialized'))).rejects.toMatchObject({ code: 'ENOENT' });
    const existing = await readdir(stateDir);
    const snapshot = await copyExternalSnapshot(stateDir, 0);
    const instance = await initialize('--public-origin', origin);
    expect(instance).toMatchObject({ instanceId: expect.any(String), controlOrigin: origin });
    expect(await initialize()).toEqual(instance);
    expect(existing).not.toContain('backups');
    expect(await readdir(backupDir)).toEqual([snapshot]);
    expect((await stat(path.join(stateDir, 'instance.initialized'))).isFile()).toBe(true);
  });

  it('upgrades a W3 database and preserves active memberships, roles and sessions in the verified backup', async () => {
    await ensurePrivateDirectory(stateDir);
    await createPrivateFile(filename);
    const versionThree = migrations.slice(0, 3);
    const database = new DatabaseSync(filename);
    const userId = randomUUID();
    const projectKey = randomUUID();
    const digest = 'd'.repeat(64);
    const now = Date.now();
    try {
      configureDatabase(database, { source: versionThree });
      await migrateDatabase(database, { filename, backupDir, seed: () => seedInstance(database), configure: () => {} }, versionThree);
      database.prepare(`INSERT INTO users
        (id, name, email_display, email_key, password_record, global_role, default_project_role, created_at)
        VALUES (?, 'Migration Fixture', 'migration@example.test', 'migration@example.test', 'fixture-record', 'Member', 'designer', ?)`)
        .run(userId, now);
      database.prepare("INSERT INTO projects (project_key, name) VALUES (?, 'Migration project')").run(projectKey);
      database.prepare("INSERT INTO project_copies (wc_id, project_key, portable_project_id, managed_locator) VALUES ('wc-fixture', ?, 'portable-fixture', 'projects/fixture')").run(projectKey);
      database.prepare("INSERT INTO project_members (project_key, user_id, joined_role, override_role) VALUES (?, ?, 'designer', 'developer')").run(projectKey, userId);
      database.prepare(`INSERT INTO browser_sessions
        (digest, user_id, epoch, csrf_secret, created_at, last_used_at, idle_expires_at, expires_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?)`)
        .run(digest, userId, 'B'.repeat(43), now, now, now + 60_000, now + 60_000);
    } finally { database.close(); }
    const store = await openExternalStore({ mode: 'external', stateDir });
    try {
      expect(await store.readSession({ digest, now })).toMatchObject({ user: { id: userId, name: 'Migration Fixture' } });
      expect(await store.access({ action: 'listTargets', userId })).toContainEqual(expect.objectContaining({ projectKey, roleId: 'developer' }));
      expect(await store.account({ action: 'listInvitations', now, offset: 0 })).toEqual({ total: 0, items: [], nextOffset: null });
    } finally { await store.close(); }
    const backups = await readdir(backupDir);
    expect(backups).toHaveLength(1);
    expect(backups[0]).toMatch(/^schema-3-/);
  });

  it('backs up WAL data, rolls a failed upgrade back, and restores the verified snapshot', async () => {
    const initial = await initialize('--public-origin', origin);
    const database = new DatabaseSync(filename);
    let snapshot: string;
    try {
      database.exec('PRAGMA wal_autocheckpoint = 0; UPDATE instance SET admin_bootstrapped_at = 123');
      const options = { filename, backupDir, seed: () => seedInstance(database), configure: () => { readInstance(database); } };
      const schemaChange = 'CREATE TABLE fixture_child (singleton INTEGER REFERENCES instance(singleton)) STRICT;';
      const badUpgrade = [...migrations, { version: nextVersion, sql: schemaChange + ' SELECT missing_column FROM instance;' }];
      configureDatabase(database, { source: badUpgrade });
      expect((await stat(`${filename}-wal`)).size).toBeGreaterThan(0);
      await expect(migrateDatabase(database, options, badUpgrade)).rejects.toThrow();
      expect(database.prepare('PRAGMA user_version').get()?.user_version).toBe(migrations.length);
      expect(database.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get('fixture_child')).toBeUndefined();

      const saved = (await readdir(backupDir)).filter(name => name.startsWith(`schema-${migrations.length}-`));
      expect(saved).toHaveLength(1);
      const [name] = saved;
      if (!name) throw new Error('Pre-migration snapshot missing');
      const location = path.join(backupDir, name);
      snapshot = path.join(location, 'design.sqlite');
      expect(JSON.parse(await readFile(path.join(location, 'metadata.json'), 'utf8'))).toEqual({
        schemaVersion: migrations.length,
        migrations: migrations.map(({ version, sql }) => ({ version, checksum: createHash('sha256').update(sql).digest('hex') })),
        databaseChecksum: createHash('sha256').update(await readFile(snapshot)).digest('hex'),
      });
      if (process.platform !== 'win32') {
        for (const dir of [stateDir, backupDir, location]) expect((await stat(dir)).mode & 0o777).toBe(0o700);
        for (const file of [snapshot, path.join(location, 'metadata.json')]) expect((await stat(file)).mode & 0o777).toBe(0o600);
      }

      const upgrade = [...migrations, { version: nextVersion, sql: schemaChange }];
      await migrateDatabase(database, options, upgrade);
      expect(database.prepare('PRAGMA user_version').get()?.user_version).toBe(nextVersion);
      expect(() => database.prepare('INSERT INTO fixture_child VALUES (?)').run(2)).toThrow(/FOREIGN KEY/);
    } finally { database.close(); }
    await expect(initialize()).rejects.toMatchObject({ code: 'external_schema_incompatible' });

    const restoredDir = path.join(directory, 'restored');
    await ensurePrivateDirectory(restoredDir);
    await copyFile(snapshot, path.join(restoredDir, 'design.sqlite'));
    const restored = await openExternalStore({ mode: 'external', stateDir: restoredDir });
    try { expect(await restored.readInstance()).toEqual({ ...initial, adminBootstrappedAt: 123 }); }
    finally { await restored.close(); }
  });
});
