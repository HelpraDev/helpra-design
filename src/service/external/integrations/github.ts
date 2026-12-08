import { z } from 'zod';
import { DesignError } from '../../../contracts/design-error.js';
import { branchNameSchema, gitOidSchema, gitPageSize, repositoryPathSchema,
  type GitBranch, type GitRepository, type GitSourceKind } from '../../../contracts/external-integrations.js';
import { GitFolderHints } from './git-folders.js';
import { gitTargetMissing, gitTreeResponseTooLarge, nextPage, pagination, type ProviderHttp } from './provider-http.js';

const repoSchema = z.object({
  id: z.number().int().positive(), full_name: repositoryPathSchema, default_branch: branchNameSchema.nullish(),
  archived: z.boolean(), disabled: z.boolean().optional(), permissions: z.object({ push: z.boolean().optional() }).optional(),
});
const branchSchema = z.object({ name: branchNameSchema, protected: z.boolean(), commit: z.object({ sha: gitOidSchema }) });
const userSchema = z.object({ login: z.string().min(1).max(128) });
const treeSchema = z.object({
  truncated: z.boolean(),
  tree: z.array(z.object({ path: z.string(), type: z.enum(['tree', 'blob', 'commit']), mode: z.string() })),
});
const inventoryTree = treeSchema.extend({ tree: z.array(treeSchema.shape.tree.element.extend({ sha: gitOidSchema })) });

function repository(value: z.infer<typeof repoSchema>): GitRepository {
  const push = value.permissions?.push;
  return { id: String(value.id), path: value.full_name, defaultBranch: value.default_branch ?? null,
    archived: value.archived || value.disabled === true, permission: push === undefined ? 'unknown' : push ? 'write' : 'read' };
}
function branch(value: z.infer<typeof branchSchema>): GitBranch {
  return { name: value.name, protected: value.protected, oid: value.commit.sha, permission: 'unknown' };
}

function repoRoute(path: string): string {
  const [owner, repo, ...rest] = path.split('/');
  if (!owner || !repo || rest.length) throw gitTargetMissing();
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

export function github(http: ProviderHttp) {
  return {
    async account() { return (await http('/user', userSchema)).data.login; },
    async repositories(page: number) {
      const { data, headers } = await http('/user/repos?sort=full_name&' + pagination(page), z.array(repoSchema).max(gitPageSize));
      return { items: data.map(repository), nextPage: nextPage(headers, page, data.length, 'github') };
    },
    async repository(id: string, path: string) {
      const value = repository((await http(repoRoute(path), repoSchema, true)).data);
      if (id !== value.id) throw gitTargetMissing();
      return value;
    },
    async branches(repo: GitRepository, page: number) {
      const { data, headers } = await http(repoRoute(repo.path) + '/branches?' + pagination(page), z.array(branchSchema).max(gitPageSize), true);
      return { items: data.map(branch), nextPage: nextPage(headers, page, data.length, 'github') };
    },
    async branch(repo: GitRepository, name: string) {
      return branch((await http(repoRoute(repo.path) + '/branches/' + encodeURIComponent(name), branchSchema, true)).data);
    },
    async mergeBase(repo: GitRepository, base: string, head: string) {
      const { data } = await http(repoRoute(repo.path) + '/compare/' + base + '...' + head + '?per_page=1',
        z.object({ merge_base_commit: z.object({ sha: gitOidSchema }) }), true);
      return data.merge_base_commit.sha;
    },
    projectMetadata(repo: GitRepository, oid: string, file: string) {
      const path = file.split('/').map(encodeURIComponent).join('/');
      return http.metadata(repoRoute(repo.path) + '/contents/' + path + '?' + new URLSearchParams({ ref: oid }));
    },
    async projectInventory(repo: GitRepository, oid: string, subdir: string) {
      let tree = oid;
      const route = repoRoute(repo.path) + '/git/trees/';
      for (const part of subdir.split('/').filter(Boolean)) {
        const { data } = await http(route + tree, inventoryTree, true);
        const entry = data.tree.find(entry => entry.path === part && entry.type === 'tree');
        if (!entry || data.truncated) throw gitTargetMissing();
        tree = entry.sha;
      }
      const { data } = await http(route + tree + '?recursive=1', inventoryTree, true);
      if (data.truncated) throw new DesignError('git_baseline_conflict', 'The pinned Git tree could not be verified in full.');
      return data.tree.filter(entry => entry.type !== 'tree')
        .map(({ path, mode, sha }) => ({ path: subdir ? subdir + '/' + path : path, mode, oid: sha }));
    },
    async folders(repo: GitRepository, oid: string, kind: GitSourceKind) {
      const hints = new GitFolderHints(kind);
      try {
        const { data } = await http(repoRoute(repo.path) + '/git/trees/' + oid + '?recursive=1', treeSchema, true, true);
        hints.truncated = data.truncated;
        for (const entry of data.tree) {
          if (entry.type === 'tree') hints.directory(entry.path);
          else if (entry.type === 'blob' && /^(100644|100755)$/u.test(entry.mode)) hints.file(entry.path);
        }
      } catch (error) {
        if (!(error instanceof DesignError) || error.code !== gitTreeResponseTooLarge) throw error;
        hints.truncated = true;
      }
      return hints.result();
    },
  };
}
