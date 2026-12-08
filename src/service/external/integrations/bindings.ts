import type { DatabaseSync } from 'node:sqlite';
import { gitBindingSchema, type GitBindingView } from '../../../contracts/external-integrations.js';
import { inTransaction } from '../auth-store.js';
import { gitStatus, pendingSource } from '../git/binding-state.js';
import { readGitProfile } from './git-profiles.js';
import type { IntegrationAction } from './protocol.js';
import { hasGitOverlap } from './source-overlap.js';

function activeProject(db: DatabaseSync, projectKey: string) {
  return db.prepare(`
    SELECT git_binding_version AS version FROM projects WHERE project_key = ? AND lifecycle = 'active'
  `).get(projectKey);
}

export function readBinding(db: DatabaseSync, projectKey: string): GitBindingView | null {
  const project = activeProject(db, projectKey);
  if (typeof project?.version !== 'number') return null;
  const binding = db.prepare(`
    SELECT b.profile_id AS profileId, p.label AS profileLabel, b.provider_repo_id AS repositoryId,
      b.repository_path AS repositoryPath, b.branch, b.subdir, b.expected_remote_oid AS expectedRemoteOid,
      b.last_commit_oid AS lastCommitOid, b.initial_create AS initialCreate
    FROM git_bindings b JOIN git_profiles p ON p.id = b.profile_id WHERE b.project_key = ?
  `).get(projectKey);
  return { version: project.version, binding: binding ? gitBindingSchema.parse({ ...binding,
    initialCreate: binding.initialCreate === 1 ? true : undefined, ...gitStatus(db, projectKey, binding.lastCommitOid) }) : null };
}

export function saveBinding(db: DatabaseSync, input: IntegrationAction<'saveBinding'>) {
  return inTransaction(db, () => saveBindingRow(db, input));
}

export function saveBindingRow(db: DatabaseSync, input: IntegrationAction<'saveBinding'>) {
  const { projectKey, version, profileVersion, binding, oid } = input;
  const project = activeProject(db, projectKey);
  if (!project) return { state: 'missing' };
  if (project.version !== version) return { state: 'conflict' };
  if (pendingSource(db, projectKey) || initializingImport(db, projectKey)) return { state: 'busy' };
  const { profileId, repositoryId, repositoryPath, branch, subdir } = binding;
  const profile = readGitProfile(db, profileId);
  if (profile?.version !== profileVersion || profile.verification !== 'verified') return { state: 'conflict' };
  const { provider, baseOrigin } = profile;
  if (hasGitOverlap(db, profile, binding, projectKey, false)) return { state: 'overlap' };
  const next = version + 1;
  db.prepare(`
    INSERT INTO git_bindings(project_key, profile_id, provider, base_origin, provider_repo_id,
      repository_path, branch, subdir, expected_remote_oid, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_key) DO UPDATE SET profile_id = excluded.profile_id, provider = excluded.provider,
      base_origin = excluded.base_origin, provider_repo_id = excluded.provider_repo_id,
      repository_path = excluded.repository_path, branch = excluded.branch, subdir = excluded.subdir,
      expected_remote_oid = excluded.expected_remote_oid, version = excluded.version, last_commit_oid = NULL, synced_revision = NULL,
      import_baseline = '[]', synced_owned_digest = NULL, initial_create = 0, initial_prepared_oid = NULL
  `).run(projectKey, profileId, provider, baseOrigin, repositoryId, repositoryPath, branch, subdir, oid, next);
  db.prepare('UPDATE projects SET git_binding_version = ? WHERE project_key = ? AND git_binding_version = ?').run(next, projectKey, version);
  return { state: 'saved', view: readBinding(db, projectKey) };
}

export function removeBinding(db: DatabaseSync, { projectKey, version }: IntegrationAction<'removeBinding'>): GitBindingView | null {
  return inTransaction(db, () => {
    if (activeProject(db, projectKey)?.version !== version) return null;
    if (pendingSource(db, projectKey) || initializingImport(db, projectKey)) return null;
    const removed = db.prepare('DELETE FROM git_bindings WHERE project_key = ? AND version = ?').run(projectKey, version);
    if (removed.changes !== 1) return null;
    db.prepare('UPDATE projects SET git_binding_version = git_binding_version + 1 WHERE project_key = ? AND git_binding_version = ?')
      .run(projectKey, version);
    return readBinding(db, projectKey);
  });
}

function initializingImport(db: DatabaseSync, projectKey: string): boolean {
  return db.prepare('SELECT import_pending FROM git_bindings WHERE project_key = ?').get(projectKey)?.import_pending === 1;
}
