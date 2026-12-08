import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { externalError } from '../../../contracts/external.js';
import { gitProfileSchema, type GitProfile } from '../../../contracts/external-integrations.js';
import { inTransaction } from '../auth-store.js';
import type { IntegrationAction } from './protocol.js';
import type { IntegrationSecrets } from './secrets.js';

import { countProfileSeeds } from '../git/seed-reservation.js';

const columns = `
  p.id, p.label, p.provider, p.base_origin AS baseOrigin, p.secret_id AS secretId,
  p.verification_state AS verification, p.verified_at AS verifiedAt, p.account, p.token_permission AS tokenPermission, p.version,
  ((SELECT count(*) FROM git_bindings WHERE profile_id = p.id) +
   (SELECT count(*) FROM git_system_sources WHERE profile_id = p.id) +
   (SELECT count(*) FROM git_ui_library_sources WHERE profile_id = p.id) +
   (SELECT count(*) FROM git_seed_reservations, json_each(profiles) WHERE value ->> 'id' = p.id)) AS bindingCount
`;
const profileRow = gitProfileSchema.omit({ hasSecret: true, verifiedAt: true }).extend({
  secretId: z.uuid(), verifiedAt: z.number().nullable(),
});
type ProfileRow = z.infer<typeof profileRow>;

function dto({ verifiedAt, secretId, ...row }: ProfileRow): GitProfile {
  return { ...row, hasSecret: Boolean(secretId), verifiedAt: verifiedAt === null ? null : new Date(verifiedAt).toISOString() };
}
function record(db: DatabaseSync, id: string): ProfileRow | undefined {
  const profile = db.prepare(`SELECT ${columns} FROM git_profiles p WHERE p.id = ?`).get(id);
  return profile && profileRow.parse(profile);
}

export function listGitProfiles(db: DatabaseSync): GitProfile[] {
  return db.prepare(`SELECT ${columns} FROM git_profiles p ORDER BY p.label COLLATE NOCASE, p.id`).all()
    .map(row => dto(profileRow.parse(row)));
}
export function readGitProfile(db: DatabaseSync, id: string): GitProfile | null {
  const profile = record(db, id);
  return profile ? dto(profile) : null;
}
export function gitCredential(db: DatabaseSync, secrets: IntegrationSecrets | undefined, { id, version }: IntegrationAction<'gitCredential'>) {
  const profile = record(db, id);
  if (profile?.version !== version) return null;
  if (!secrets) throw externalError('external_account_key_unavailable');
  return secrets.read(profile.secretId, 'git_profile');
}

export function saveGitProfile(db: DatabaseSync, secrets: IntegrationSecrets | undefined, input: IntegrationAction<'saveGitProfile'>) {
  return inTransaction(db, () => {
    const { label, baseOrigin, provider, account, secret, tokenPermission } = input.profile;
    const id = input.id ?? randomUUID();
    const previous = input.id && record(db, id);
    if (input.id && (!previous || previous.version !== input.expectedVersion)) return { state: 'conflict' };
    const identityChanged = previous && (previous.provider !== provider || previous.baseOrigin !== baseOrigin);
    if (previous && countProfileSeeds(db, id) && (identityChanged || secret === undefined || previous.account !== account)) {
      return { state: 'in_use' };
    }
    if (identityChanged && previous.bindingCount) return { state: 'in_use' };
    if ((!previous || identityChanged) && secret === undefined) return { state: 'conflict' };
    if (db.prepare('SELECT 1 FROM git_profiles WHERE label = ? AND id <> ?').get(label, id)) return { state: 'duplicate' };
    if (secret !== undefined) {
      if (!secrets) throw externalError('external_account_key_unavailable');
      secrets.write(id, 'git_profile', secret);
    }
    if (previous) {
      db.prepare(`
        UPDATE git_profiles SET label = ?, provider = ?, base_origin = ?, account = ?, token_permission = ?, verified_at = ?,
          verification_state = 'verified', version = version + 1 WHERE id = ? AND version = ?
      `).run(label, provider, baseOrigin, account, tokenPermission, input.now, id, previous.version);
    } else {
      db.prepare(`
        INSERT INTO git_profiles(id, label, provider, base_origin, account, token_permission, verified_at, verification_state, secret_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'verified', ?)
      `).run(id, label, provider, baseOrigin, account, tokenPermission, input.now, id);
    }
    return { state: 'saved', profile: readGitProfile(db, id) };
  });
}

export function recordGitVerification(db: DatabaseSync, input: IntegrationAction<'recordGitVerification'>): GitProfile | null {
  return inTransaction(db, () => {
    if (countProfileSeeds(db, input.id)) return null;
    const changed = db.prepare(`
      UPDATE git_profiles SET verification_state = ?, account = COALESCE(?, account), token_permission = ?,
        verified_at = CASE WHEN ? = 'verified' THEN ? ELSE verified_at END, version = version + 1
      WHERE id = ? AND version = ?
    `).run(input.state, input.account ?? null, input.tokenPermission ?? null, input.state, input.now, input.id, input.version);
    return changed.changes === 1 ? readGitProfile(db, input.id) : null;
  });
}

export function removeGitProfile(db: DatabaseSync, { id, version }: IntegrationAction<'removeGitProfile'>) {
  return inTransaction(db, () => {
    const profile = record(db, id);
    if (profile?.version !== version) return { state: 'conflict' };
    if (profile.bindingCount) {
      const projects = db.prepare(`
        SELECT p.project_key AS projectKey, p.name FROM git_bindings b JOIN projects p USING (project_key)
        WHERE b.profile_id = ? ORDER BY p.name, p.project_key LIMIT 25
      `).all(id);
      const systems = db.prepare(`
        SELECT system_id AS systemId, coalesce(name, system_id) AS name FROM git_system_sources
        WHERE profile_id = ?
        UNION SELECT system_id, system_id FROM git_ui_library_sources WHERE profile_id = ?
        ORDER BY name, systemId LIMIT 25
      `).all(id, id);
      return { state: 'in_use', total: profile.bindingCount, projects, systems };
    }
    db.prepare('DELETE FROM git_profiles WHERE id = ? AND version = ?').run(id, version);
    db.prepare("DELETE FROM secret_values WHERE id = ? AND purpose = 'git_profile'").run(profile.secretId);
    return { state: 'saved' };
  });
}
