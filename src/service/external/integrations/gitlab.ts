import { z } from 'zod';
import { branchNameSchema, gitOidSchema, gitPageSize, repositoryPathSchema,
  type GitBranch, type GitRepository, type GitSourceKind } from '../../../contracts/external-integrations.js';
import { GitFolderHints, isGitManifest } from './git-folders.js';
import { DesignError } from '../../../contracts/design-error.js';
import { gitTargetMissing, nextPage, pagination, type ProviderHttp } from './provider-http.js';

const access = z.object({ access_level: z.number().int() }).nullish();
const repoSchema = z.object({
  id: z.number().int().positive(), path_with_namespace: repositoryPathSchema, default_branch: branchNameSchema.nullish(),
  archived: z.boolean(), permissions: z.object({ project_access: access, group_access: access }).nullish(),
});
const branchSchema = z.object({
  name: branchNameSchema, protected: z.boolean(), can_push: z.boolean().optional(), commit: z.object({ id: gitOidSchema }),
});
const userSchema = z.object({ username: z.string().min(1).max(128) });
const tokenSchema = z.object({ scopes: z.array(z.string()).nullish() });
const treePageSize = 100;
const treePageLimit = 8;
const treeSchema = z.array(z.object({ path: z.string(), type: z.enum(['tree', 'blob', 'commit']), mode: z.string() })).max(treePageSize);
const inventoryPage = z.array(treeSchema.element.extend({ id: gitOidSchema })).max(treePageSize);

function repository(value: z.infer<typeof repoSchema>): GitRepository {
  const permission = Math.max(value.permissions?.project_access?.access_level ?? -1, value.permissions?.group_access?.access_level ?? -1);
  return { id: String(value.id), path: value.path_with_namespace, defaultBranch: value.default_branch ?? null,
    archived: value.archived, permission: permission < 0 ? 'unknown' : permission >= 30 ? 'write' : 'read' };
}
function branch(value: z.infer<typeof branchSchema>): GitBranch {
  return { name: value.name, protected: value.protected, oid: value.commit.id,
    permission: value.can_push === undefined ? 'unknown' : value.can_push ? 'write' : 'read' };
}
const repoRoute = (id: string) => '/projects/' + id;

async function tokenPermission(http: ProviderHttp): Promise<'read' | 'write'> {
  try {
    const { data } = await http('/personal_access_tokens/self', tokenSchema, true);
    return data.scopes?.some(scope => scope === 'api' || scope === 'write_repository') ? 'write' : 'read';
  } catch (error) {
    // An instance can expose project data while withholding the token's own scope metadata.
    if (error instanceof DesignError && ['git_credentials', 'git_permission', 'git_target_not_found'].includes(error.code)) return 'read';
    throw error;
  }
}

export function gitlab(http: ProviderHttp) {
  return {
    async account() { return (await http('/user', userSchema)).data.username; },
    tokenPermission: () => tokenPermission(http),
    async repositories(page: number) {
      const { data, headers } = await http('/projects?membership=true&order_by=id&sort=asc&' + pagination(page), z.array(repoSchema).max(gitPageSize));
      return { items: data.map(repository), nextPage: nextPage(headers, page, data.length, 'gitlab') };
    },
    async repository(id: string, path: string) {
      const value = repository((await http(repoRoute(id), repoSchema, true)).data);
      if (value.id !== id || value.path.toLowerCase() !== path.toLowerCase()) throw gitTargetMissing();
      return value;
    },
    async branches(repo: GitRepository, page: number) {
      const { data, headers } = await http(repoRoute(repo.id) + '/repository/branches?' + pagination(page), z.array(branchSchema).max(gitPageSize), true);
      return { items: data.map(branch), nextPage: nextPage(headers, page, data.length, 'gitlab') };
    },
    async branch(repo: GitRepository, name: string) {
      return branch((await http(repoRoute(repo.id) + '/repository/branches/' + encodeURIComponent(name), branchSchema, true)).data);
    },
    async mergeBase(repo: GitRepository, base: string, head: string) {
      const query = new URLSearchParams([['refs[]', base], ['refs[]', head]]);
      const { data } = await http(repoRoute(repo.id) + '/repository/merge_base?' + query, z.object({ id: gitOidSchema }), true);
      return data.id;
    },
    projectMetadata(repo: GitRepository, oid: string, file: string) {
      return http.metadata(repoRoute(repo.id) + '/repository/files/' + encodeURIComponent(file) + '/raw?' + new URLSearchParams({ ref: oid }));
    },
    async projectInventory(repo: GitRepository, oid: string, subdir: string) {
      const entries = [];
      for (let page = 1; page <= 201; page++) {
        const query = new URLSearchParams({ ref: oid, path: subdir, recursive: 'true', page: String(page), per_page: String(treePageSize) });
        const { data, headers } = await http(repoRoute(repo.id) + '/repository/tree?' + query, inventoryPage, true);
        for (const { path, id, mode, type } of data) if (type !== 'tree') entries.push({ path, oid: id, mode });
        if (headers['x-next-page'] !== String(page + 1) && data.length < treePageSize) return entries;
      }
      throw new DesignError('git_baseline_conflict', 'The pinned Git tree could not be verified in full.');
    },
    async folder(repo: GitRepository, oid: string, kind: GitSourceKind, path: string) {
      const query = new URLSearchParams({ ref: oid, path, per_page: String(treePageSize) });
      try {
        const { data } = await http(repoRoute(repo.id) + '/repository/tree?' + query, treeSchema, true);
        const manifest = data.some(entry => entry.type === 'blob' && /^(100644|100755)$/u.test(entry.mode) &&
          isGitManifest(kind, entry.path.slice(path.length + 1)));
        return { items: data.length ? [{ path, manifest }] : [], truncated: false };
      } catch (error) {
        if (error instanceof DesignError && error.code === 'git_target_not_found') return { items: [], truncated: false };
        throw error;
      }
    },
    async folders(repo: GitRepository, oid: string, kind: GitSourceKind) {
      const hints = new GitFolderHints(kind);
      for (let page = 1; page <= treePageLimit; page++) {
        const query = new URLSearchParams({ ref: oid, recursive: 'true', page: String(page), per_page: String(treePageSize) });
        const { data, headers } = await http(repoRoute(repo.id) + '/repository/tree?' + query, treeSchema, true);
        for (const entry of data) {
          if (entry.type === 'tree') hints.directory(entry.path);
          else if (entry.type === 'blob' && /^(100644|100755)$/u.test(entry.mode)) hints.file(entry.path);
        }
        if (headers['x-next-page'] !== String(page + 1) && data.length < treePageSize) return hints.result();
      }
      hints.truncated = true;
      return hints.result();
    },
  };
}
