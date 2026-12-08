import type { DatabaseSync } from 'node:sqlite';
import type { GitProfile, GitSource } from '../../../contracts/external-integrations.js';

export function hasGitOverlap(db: DatabaseSync, profile: GitProfile, binding: GitSource,
  excludedProject: string | null, includeImportedSystems: boolean) {
  const { provider, baseOrigin } = profile;
  const { repositoryId, branch, subdir } = binding;
  return Boolean(db.prepare(`
    WITH targets(subdir) AS (
      SELECT subdir FROM git_bindings WHERE provider = ? AND base_origin = ? AND provider_repo_id = ? AND branch = ?
        AND project_key IS NOT ?
      UNION ALL
      SELECT s.subdir FROM git_system_sources s JOIN git_profiles p ON p.id = s.profile_id
        WHERE p.provider = ? AND p.base_origin = ? AND s.repository_id = ? AND s.branch = ?
        AND (s.initial_create = 1 OR ? = 1)
    )
    SELECT 1 FROM targets WHERE subdir = ? OR subdir = '' OR ? = ''
      OR substr(subdir, 1, length(?) + 1) = ? || '/'
      OR substr(?, 1, length(subdir) + 1) = subdir || '/'
    LIMIT 1
  `).get(provider, baseOrigin, repositoryId, branch, excludedProject, provider, baseOrigin, repositoryId, branch,
    Number(includeImportedSystems), subdir, subdir, subdir, subdir, subdir));
}
