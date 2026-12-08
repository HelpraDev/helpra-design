import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { DesignError } from '../../src/contracts/design-error.js';
import { gitProfileSchema } from '../../src/contracts/external-integrations.js';
import { GitAutoSyncScheduler, GitRepositoryFlights } from '../../src/service/external/git/auto-sync.js';
import { gitAutoTargetSchema, syncResults } from '../../src/service/external/git/auto-sync-protocol.js';
import { gitAutoSyncStore } from '../../src/service/external/git/auto-sync-store.js';
import { GitProcess } from '../../src/service/external/git/git-process.js';
import { RemoteRef, type GitRemote } from '../../src/service/external/git/remote-ref.js';
import { migrations } from '../../src/service/external/migrations.js';

const profileId = randomUUID();
const base = 'a'.repeat(40);
const next = 'b'.repeat(40);
const profile = gitProfileSchema.parse({
  id: profileId, label: 'Fixture', provider: 'gitlab', baseOrigin: 'https://fixture.example.test',
  version: 1, verification: 'verified', verifiedAt: null, account: 'fixture', tokenPermission: 'read',
  bindingCount: 0, hasSecret: true,
});

function gate<T>() {
  let release: (value: T) => void = () => {};
  const promise = new Promise<T>(resolve => { release = resolve; });
  return { promise, resolve: release };
}

function fixture() {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
  for (const migration of migrations) db.exec(migration.sql);
  const targets = ['project', 'system', 'ui'].map((kind, index) => gitAutoTargetSchema.parse({
    kind, targetId: kind === 'project' ? randomUUID() : kind, version: 2, profileId, repositoryId: '10',
    repositoryPath: 'alpha/design', branch: 'main', subdir: 'source-' + index, oid: base,
    busy: false, nextRetryAt: null, previousOid: null,
  }));
  const ref = new RemoteRef(new GitProcess(tmpdir(), new AbortController().signal), new URL('https://fixture.example.test/alpha/design.git'), 'main', [], {});
  const checkHead = vi.spyOn(ref, 'checkHead').mockResolvedValue(base);
  vi.spyOn(ref.git, 'text').mockResolvedValue('tree fixture');
  vi.spyOn(ref, 'contains').mockResolvedValue(false);
  const useSource: GitRemote['useSource'] = (_profile, _source, _oid, _signal, action) => action(ref, tmpdir());
  const fetched = vi.fn();
  const useSnapshot: GitRemote['useSnapshot'] = (_profile, source, oid, _signal, action, _limit, checked) => {
    fetched(source.repositoryPath, oid, checked);
    return action(ref, tmpdir());
  };
  const changed = vi.fn();
  const record = vi.fn(async (value: Parameters<ConstructorParameters<typeof GitAutoSyncScheduler>[0]['record']>[0]) =>
    syncResults.updateAutoSync.parse(gitAutoSyncStore(db, value)));
  const ancestor = vi.fn(async () => true);
  const apply = vi.fn(async (target: typeof targets[number]) => {
    if (target.kind === 'project') db.prepare('UPDATE git_bindings SET expected_remote_oid = ? WHERE project_key = ?').run(next, target.targetId);
    else if (target.kind === 'system') db.prepare('UPDATE git_system_sources SET oid = ? WHERE system_id = ?').run(next, target.targetId);
    else gitAutoSyncStore(db, { action: 'advanceUiCache', systemId: target.targetId, version: target.version, oldOid: target.oid, oid: next });
    return { oid: next, changed: true };
  });
  const verifyReadableDestination = vi.fn<ConstructorParameters<typeof GitAutoSyncScheduler>[0]['verifyReadableDestination']>()
    .mockResolvedValue(undefined);
  const scheduler = new GitAutoSyncScheduler({
    verifyReadableDestination,
    listTargets: async () => syncResults.listAutoSync.parse(gitAutoSyncStore(db, { action: 'listAutoSync' })), record,
    busy: async ({ profileId, repositoryId, repositoryPath, branch }) =>
      syncResults.readAutoSyncBusy.parse(gitAutoSyncStore(db, { action: 'readAutoSyncBusy', profileId, repositoryId, repositoryPath, branch })),
    flights: new GitRepositoryFlights(), remote: { useSource, useSnapshot }, profile: async () => profile,
    apply, changed, ancestor });
  for (const target of targets) {
    const { targetId, subdir } = target;
    if (target.kind === 'project') {
      db.prepare('INSERT INTO projects (project_key, name) VALUES (?, ?)').run(targetId, 'Fixture');
      db.prepare(`INSERT INTO git_bindings (project_key, profile_id, provider, base_origin, provider_repo_id, repository_path,
        branch, subdir, expected_remote_oid, version) VALUES (?, ?, 'gitlab', ?, '10', 'alpha/design', 'main', ?, ?, 2)`)
        .run(targetId, profileId, profile.baseOrigin, subdir, base);
    }
    if (target.kind === 'system') db.prepare(`INSERT INTO git_system_sources (system_id, profile_id, repository_id,
      repository_path, branch, subdir, oid, version) VALUES (?, ?, '10', 'alpha/design', 'main', ?, ?, 2)`).run(targetId, profileId, subdir, base);
    if (target.kind === 'ui') db.prepare(`INSERT INTO git_ui_library_sources (system_id, source_id, profile_id, repository_id,
      repository_path, branch, subdir, package_name, last_synced_oid, version) VALUES (?, 'helpra-ui', ?, '10', 'alpha/design', 'main', ?, '@helpra/ui', ?, 2)`)
        .run(targetId, profileId, subdir, base);
  }
  return { db, scheduler, record, changed, fetched, targets, apply, ancestor, checkHead, verifyReadableDestination, close: async () => { await scheduler.close(); db.close(); } };
}

describe('Git auto sync', () => {
  it('shares one ref check and fetch across all three targets, and emits nothing for an unchanged head', async () => {
    const fx = fixture();
    try {
      await fx.scheduler.check();
      expect(fx.checkHead).toHaveBeenCalledTimes(1);
      expect(fx.fetched).not.toHaveBeenCalled();
      expect(fx.changed).toHaveBeenCalledTimes(3);
      fx.changed.mockClear();
      fx.record.mockClear();
      await fx.scheduler.check();
      expect(fx.changed).not.toHaveBeenCalled();
      expect(fx.record.mock.calls.map(([input]) => input.outcome)).toEqual(['unchanged', 'unchanged', 'unchanged']);
      fx.checkHead.mockResolvedValue(next);
      await Promise.all([fx.scheduler.check(), fx.scheduler.manual('system', 'system'), fx.scheduler.manual('ui', 'ui')]);
      expect(fx.checkHead).toHaveBeenCalledTimes(3);
      expect(fx.fetched).toHaveBeenCalledExactlyOnceWith('alpha/design', next, true);
      expect(fx.apply).toHaveBeenCalledTimes(3);
      expect(fx.changed).toHaveBeenCalledTimes(3);
      expect(fx.db.prepare('SELECT last_synced_oid, previous_oid FROM git_ui_library_sources').get())
        .toMatchObject({ last_synced_oid: next, previous_oid: base });
    } finally { await fx.close(); }
  });

  it('verifies each saved repository ID even when bindings share the same Git URL', async () => {
    const fx = fixture();
    try {
      fx.db.prepare("UPDATE git_ui_library_sources SET repository_id = '20'").run();
      fx.verifyReadableDestination.mockImplementation(async (_profile, source) => {
        if (source.repositoryId === '20') throw new DesignError('missing_reference', 'Repository ID and path differ.');
      });
      fx.checkHead.mockResolvedValue(next);
      await fx.scheduler.check();
      expect(fx.verifyReadableDestination.mock.calls.map(([, target]) => target.repositoryId).sort()).toEqual(['10', '20']);
      expect(fx.checkHead).toHaveBeenCalledOnce();
      expect(fx.apply.mock.calls.map(([target]) => target.kind).sort()).toEqual(['project', 'system']);
      expect(fx.db.prepare('SELECT last_synced_oid, last_error_code FROM git_ui_library_sources').get())
        .toMatchObject({ last_synced_oid: base, last_error_code: 'missing_reference' });
    } finally { await fx.close(); }
  });

  it('checks profile access and confines manual sync to the selected binding', async () => {
    const fx = fixture();
    try {
      const expected = fx.targets.find(target => target.kind === 'project');
      if (!expected) throw new Error('Missing project fixture');
      fx.checkHead.mockResolvedValue(next);
      const denied = vi.fn(async () => { throw new DesignError('forbidden', 'Profile permission is required'); });
      await expect(fx.scheduler.manual('project', expected.targetId, expected.version, denied)).rejects.toMatchObject({ code: 'forbidden' });
      expect(denied).toHaveBeenCalledExactlyOnceWith(profileId);
      expect(fx.checkHead).not.toHaveBeenCalled();
      const allowed = vi.fn(async () => {});
      expect(await fx.scheduler.manual('project', expected.targetId, expected.version, allowed)).toBe('checked');
      expect(fx.apply).toHaveBeenCalledTimes(1);
      expect(fx.apply.mock.calls[0]?.[0].targetId).toBe(expected.targetId);
      expect(allowed).toHaveBeenCalledTimes(3);
    } finally { await fx.close(); }
  });

  it('keeps the ref busy while a first outbound job belongs to an ineligible project', async () => {
    const fx = fixture();
    try {
      const project = fx.targets.find(target => target.kind === 'project');
      if (!project) throw new Error('Missing project fixture');
      fx.db.prepare('UPDATE git_bindings SET initial_create = 1, last_commit_oid = NULL WHERE project_key = ?').run(project.targetId);
      expect(await fx.scheduler.manual('system', 'system', 2)).toBe('busy');
      expect(fx.checkHead).not.toHaveBeenCalled();
      const id = randomUUID();
      fx.db.prepare(`INSERT INTO git_jobs (intent_id, project_key, binding_version, sequence, state, next_at)
        VALUES (?, ?, 2, 1, 'queued', 0)`).run(id, project.targetId);
      expect(await fx.scheduler.manual('system', 'system', 2)).toBe('busy');
      expect(fx.checkHead).not.toHaveBeenCalled();
      fx.db.prepare('DELETE FROM git_jobs WHERE intent_id = ?').run(id);
      fx.db.prepare('UPDATE git_bindings SET import_pending = 1 WHERE project_key = ?').run(project.targetId);
      expect(await fx.scheduler.manual('system', 'system', 2)).toBe('busy');
      expect(fx.checkHead).not.toHaveBeenCalled();
      fx.db.prepare('UPDATE git_bindings SET initial_create = 0, import_pending = 0 WHERE project_key = ?').run(project.targetId);
      fx.db.prepare('UPDATE git_system_sources SET initial_create = 1, last_commit_oid = NULL, initial_prepared_oid = NULL WHERE system_id = ?').run('system');
      expect(await fx.scheduler.manual('project', project.targetId, 2)).toBe('busy');
      expect(fx.checkHead).not.toHaveBeenCalled();
      fx.db.prepare('INSERT INTO design_systems (system_id, created_by_user_id, archive_id) VALUES (?, ?, ?)').run('system', randomUUID(), randomUUID());
      expect(await fx.scheduler.manual('project', project.targetId, 2)).toBe('checked');
      expect(fx.checkHead).toHaveBeenCalledTimes(1);
    } finally { await fx.close(); }
  });

  it('preserves the Git coordinates of all pending UI snapshot receipts', async () => {
    const fx = fixture();
    try {
      const { db } = fx;
      const separate = { profileId, repositoryId: '20', repositoryPath: 'alpha/ui', branch: 'release', subdir: 'packages/ui', oid: base };
      const attach = { binding: { binding: separate } };
      db.prepare('INSERT INTO git_ui_binding_edits (system_id, receipt) VALUES (?, ?)').run('ui', JSON.stringify(attach));
      db.prepare('INSERT INTO git_ui_binding_edits (system_id, receipt) VALUES (?, ?)').run('system', JSON.stringify({ oid: base }));
      db.prepare(`INSERT INTO git_system_incoming (system_id, version, old_oid, oid, base_revision, next_revision, ui_cached_oid, committed)
        VALUES ('system', 2, ?, ?, 'previous', 'next', ?, 1)`).run(base, next, next);
      const sameRepo = { profileId, repositoryId: '10', repositoryPath: 'alpha/design', branch: 'main', subdir: 'source-1', sameRepo: true };
      expect(syncResults.listPendingUiCaches.parse(gitAutoSyncStore(db, { action: 'listPendingUiCaches' }))).toEqual([
        { ...separate, sameRepo: false }, { ...sameRepo, oid: base }, { ...sameRepo, oid: next },
      ]);
    } finally { await fx.close(); }
  });

  it('keeps source baselines on conflict and backs off repeated errors without repeated notifications', async () => {
    const fx = fixture();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      fx.checkHead.mockResolvedValue(next);
      fx.apply.mockRejectedValue(new DesignError('git_baseline_conflict', 'Local work exists.'));
      await fx.scheduler.check();
      const row = () => fx.db.prepare('SELECT * FROM git_system_sources WHERE system_id = ?').get('system');
      expect(row()).toMatchObject({ oid: base, sync_status: 'conflict',
        last_error_code: 'git_non_fast_forward_conflict', error_streak: 1, next_retry_at: 61_000 });
      expect(fx.changed).toHaveBeenCalledTimes(3);
      clock.mockReturnValue(60_000);
      await fx.scheduler.check();
      expect(fx.checkHead).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(61_000);
      await fx.scheduler.check();
      expect(row()).toMatchObject({ oid: base, error_streak: 2, next_retry_at: 181_000 });
      expect(fx.changed).toHaveBeenCalledTimes(3);
      fx.checkHead.mockRejectedValue(new DesignError('git_credentials', 'The token was revoked.'));
      await fx.scheduler.manual('system', 'system');
      expect(row()).toMatchObject({ oid: base, sync_status: 'error', last_error_code: 'auth_error', error_streak: 1 });
      expect(fx.changed).toHaveBeenCalledTimes(4);
    } finally { clock.mockRestore(); await fx.close(); }
  });

  it('reports a removed branch without fetching or replacing its previous snapshot', async () => {
    const fx = fixture();
    try {
      fx.checkHead.mockResolvedValue(null);
      await fx.scheduler.check();
      expect(fx.checkHead).toHaveBeenCalledTimes(1);
      expect(fx.fetched).not.toHaveBeenCalled();
      expect(fx.changed).toHaveBeenCalledTimes(3);
      expect(fx.db.prepare('SELECT last_synced_oid, last_error_code FROM git_ui_library_sources').get())
        .toMatchObject({ last_synced_oid: base, last_error_code: 'git_branch_missing' });
    } finally { await fx.close(); }
  });

  it('rejects a divergent UI branch without changing the cached OID', async () => {
    const fx = fixture();
    try {
      fx.checkHead.mockResolvedValue(next);
      fx.ancestor.mockResolvedValue(false);
      await expect(fx.scheduler.manual('ui', 'ui', 2)).resolves.toBe('checked');
      expect(fx.apply).not.toHaveBeenCalled();
      expect(fx.db.prepare('SELECT last_synced_oid, last_error_code FROM git_ui_library_sources').get())
        .toMatchObject({ last_synced_oid: base, last_error_code: 'git_non_fast_forward_conflict' });
    } finally { await fx.close(); }
  });

  it('does not touch backoff when a target in the same branch has an outbound job and rejects a stale manual version', async () => {
    const fx = fixture();
    try {
      const project = fx.targets.find(target => target.kind === 'project');
      if (!project) throw new Error('Missing project fixture');
      const intent = randomUUID();
      fx.db.prepare(`INSERT INTO source_intents (id, project_key, wc_id, actor_id, actor_name, actor_kind, channel, op_id,
        request_hash, base_revision, state, created_at) VALUES (?, ?, ?, ?, 'Fixture', 'human', 'http', ?, ?, ?, 'prepared', 1)`)
        .run(intent, project.targetId, 'fixture-copy', randomUUID(), intent, 'hash', 'revision');
      const sequence = Number(fx.db.prepare('SELECT sequence FROM source_intents WHERE id = ?').get(intent)?.sequence);
      fx.db.prepare(`INSERT INTO git_jobs (intent_id, project_key, sequence, binding_version, state, priority, next_at)
        VALUES (?, ?, ?, 2, 'queued', 1, 0)`).run(intent, project.targetId, sequence);
      fx.db.prepare('UPDATE git_ui_library_sources SET next_retry_at = ?, error_streak = 3').run(7_000);
      await expect(fx.scheduler.manual('ui', 'ui', 1)).rejects.toMatchObject({ code: 'git_binding_conflict' });
      await expect(fx.scheduler.manual('ui', 'ui', 2)).resolves.toBe('busy');
      expect(fx.checkHead).not.toHaveBeenCalled();
      expect(fx.db.prepare('SELECT error_streak, next_retry_at FROM git_ui_library_sources').get())
        .toMatchObject({ error_streak: 3, next_retry_at: 7_000 });
    } finally { await fx.close(); }
  });

  it.each(['git_bindings', 'git_system_sources'] as const)('isolates initial publication busy state in %s by repository ID', async table => {
    const fx = fixture();
    try {
      fx.db.prepare('UPDATE git_ui_library_sources SET repository_id = ?').run('20');
      fx.db.prepare(`UPDATE ${table} SET initial_create = 1`).run();
      fx.verifyReadableDestination.mockImplementation(async (_profile, source) => {
        if (source.repositoryId !== '20') throw new DesignError('missing_reference', 'Old repository ID.');
      });
      fx.checkHead.mockResolvedValue(next);
      await expect(fx.scheduler.manual('ui', 'ui', 2)).resolves.toBe('checked');
      expect(fx.apply).toHaveBeenCalledTimes(1);
      expect(fx.db.prepare('SELECT last_synced_oid FROM git_ui_library_sources').get()).toMatchObject({ last_synced_oid: next });
    } finally { await fx.close(); }
  });

  it('admits two ref checks and one fetch at a time across independent repositories', async () => {
    const repository = (index: number) => gitAutoTargetSchema.parse({
      kind: 'ui', targetId: 'library-' + index, version: 1, profileId, repositoryId: '10',
      repositoryPath: 'alpha/repo-' + index, branch: 'main', subdir: 'ui', oid: base,
      busy: false, nextRetryAt: null, previousOid: null,
    });
    const targets = [1, 2, 3].map(repository);
    const ref = new RemoteRef(new GitProcess(tmpdir(), new AbortController().signal),
      new URL('https://fixture.example.test/alpha/design.git'), 'main', [], {});
    const gates = [gate<string>(), gate<string>(), gate<string>()];
    let checks = 0;
    let fetches = 0;
    const check = vi.spyOn(ref, 'checkHead').mockImplementation(() => {
      const gate = gates[checks++];
      if (!gate) throw new Error('Unexpected Git probe');
      return gate.promise;
    });
    vi.spyOn(ref.git, 'text').mockResolvedValue('parent ' + base);
    const permission = gate<void>();
    const useSnapshot: GitRemote['useSnapshot'] = async (_profile, _source, _oid, _signal, action) => {
      if (++fetches === 1) await permission.promise;
      return action(ref, tmpdir());
    };
    const scheduler = new GitAutoSyncScheduler({ flights: new GitRepositoryFlights(), listTargets: async () => targets,
      profile: async () => profile, verifyReadableDestination: async () => {}, ancestor: async () => true, record: async () => true, changed: vi.fn(),
      remote: { useSnapshot, useSource: (_profile, _source, _oid, _signal, action) => action(ref, tmpdir()) },
      apply: async () => ({ oid: next }), });
    const tick = scheduler.check();
    try {
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(2));
      gates[0]?.resolve(base);
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(3));
      gates[1]?.resolve(next);
      gates[2]?.resolve(next);
      await vi.waitFor(() => expect(fetches).toBe(1));
      permission.resolve(undefined);
      await tick;
      expect(fetches).toBe(2);
    } finally {
      for (const gate of gates) gate.resolve(next);
      permission.resolve(undefined);
      await tick;
      await scheduler.close();
    }
  });

  it('checks every minute and stops the timer on shutdown', async () => {
    vi.useFakeTimers();
    const fx = fixture();
    try {
      fx.scheduler.start();
      await vi.advanceTimersByTimeAsync(3001);
      expect(fx.checkHead).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fx.checkHead).toHaveBeenCalledTimes(2);
      await fx.close();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fx.checkHead).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
