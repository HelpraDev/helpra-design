import { DesignError } from '../../../contracts/design-error.js';
import { absentGitBranch, gitlabTokenScopeRequired, gitOidSchema, type GitBindingInput, type GitBranch, type GitProfile, type GitProfileInput,
  type GitRepository, type GitSource, type GitSourceKind } from '../../../contracts/external-integrations.js';
import type { ExternalStore } from '../store.js';
import { github } from './github.js';
import { gitlab } from './gitlab.js';
import { integrationConflict } from './protocol.js';
import type { IntegrationNetwork } from './network.js';
import { gitTargetMissing, gitVerificationFailure, providerHttp } from './provider-http.js';

type RepoSelection = Pick<GitBindingInput, 'repositoryId' | 'repositoryPath'>;
type GitClient = ReturnType<typeof github> | ReturnType<typeof gitlab>;
const emptyBranch = (repo: GitRepository) => repo.defaultBranch ?? 'main';

function readTokenPermission(client: GitClient): Promise<GitProfile['tokenPermission']> | null {
  return 'tokenPermission' in client ? client.tokenPermission() : null;
}

export class GitIntegrations {
  constructor(private readonly store: ExternalStore, private readonly network: IntegrationNetwork) {}

  async profile(id: string, version?: number): Promise<GitProfile> {
    const profile = await this.store.integration({ action: 'readGitProfile', id });
    if (!profile) throw gitTargetMissing();
    if (version !== undefined && profile.version !== version) throw integrationConflict();
    return profile;
  }

  private client(profile: Pick<GitProfile, 'provider' | 'baseOrigin'>, secret: string, signal?: AbortSignal): GitClient {
    const http = providerHttp(this.network, { ...profile, secret }, signal);
    return profile.provider === 'github' ? github(http) : gitlab(http);
  }

  private async savedClient(profile: GitProfile, signal?: AbortSignal) {
    const secret = await this.store.integration({ action: 'gitCredential', id: profile.id, version: profile.version });
    if (secret === null) throw integrationConflict();
    return this.client(profile, secret, signal);
  }

  private async verifiedClient(profile: GitProfile, signal?: AbortSignal) {
    if (profile.verification !== 'verified') throw new DesignError('git_unverified', 'Verify this Git profile before selecting a repository.');
    return this.savedClient(profile, signal);
  }

  async verifyInput(input: GitProfileInput, previous?: GitProfile) {
    const sameOrigin = previous?.provider === input.provider && previous.baseOrigin === input.baseOrigin;
    if (previous && !sameOrigin && previous.bindingCount) {
      throw new DesignError('git_profile_in_use_conflict', 'Remove this profile’s project bindings before changing its provider or origin.');
    }
    if (!input.secret && !sameOrigin) throw new DesignError('git_secret_required', 'Enter a token for the selected provider and origin.');
    const client = input.secret ? this.client(input, input.secret) : previous && await this.savedClient(previous);
    if (!client) throw integrationConflict();
    return this.verify(client);
  }

  async verifySaved(profile: GitProfile) {
    try {
      return { state: 'verified' as const, ...await this.verify(await this.savedClient(profile)) };
    } catch (error) {
      const state = gitVerificationFailure(error);
      if (!state) throw error;
      return { state };
    }
  }

  private async verify(client: GitClient) {
    const account = await client.account();
    const [tokenPermission] = await Promise.all([readTokenPermission(client), client.repositories(1)]);
    return { account, tokenPermission };
  }

  async repositories(profile: GitProfile, page: number, signal?: AbortSignal) {
    const client = await this.verifiedClient(profile, signal);
    const [result, tokenPermission] = await Promise.all([client.repositories(page), readTokenPermission(client)]);
    if (tokenPermission !== 'read') return result;
    return { ...result, items: result.items.map(repo => ({ ...repo, permission: tokenPermission })) };
  }

  async branches(profile: GitProfile, selection: RepoSelection, page: number, signal?: AbortSignal) {
    const { client, repo, tokenPermission } = await this.resolveRepository(profile, selection, signal);
    const result = await client.branches(repo, page);
    if (page === 1 && !result.items.length && !result.nextPage) return { ...result, emptyBranch: emptyBranch(repo) };
    return { ...result, items: result.items.map(branch => this.effectiveBranch(repo, branch, tokenPermission)) };
  }

  async folders(profile: GitProfile, input: RepoSelection & { branch: string; kind: GitSourceKind; subdir?: string }, signal?: AbortSignal) {
    const deadline = AbortSignal.timeout(10_000);
    const client = await this.verifiedClient(profile, signal ? AbortSignal.any([signal, deadline]) : deadline);
    const repo = await client.repository(input.repositoryId, input.repositoryPath);
    try {
      const branch = await client.branch(repo, input.branch);
      if (branch.name !== input.branch) throw gitTargetMissing();
      if (input.subdir) {
        if (!('folder' in client)) throw new DesignError('invalid_input', 'Exact folder lookup requires a GitLab profile.');
        return await client.folder(repo, branch.oid, input.kind, input.subdir);
      }
      return await client.folders(repo, branch.oid, input.kind);
    } catch (error) {
      if (error instanceof DesignError && error.code === 'git_target_not_found' &&
          (repo.defaultBranch === null || repo.defaultBranch === input.branch)) {
        const branches = await client.branches(repo, 1);
        if (!branches.items.length && !branches.nextPage) return { items: [], truncated: false };
      }
      throw error;
    }
  }

  async isAncestor(profile: GitProfile, selection: RepoSelection, base: string, head: string, signal: AbortSignal): Promise<boolean> {
    const client = await this.verifiedClient(profile, signal);
    try {
      const repo = await client.repository(selection.repositoryId, selection.repositoryPath);
      return await client.mergeBase(repo, gitOidSchema.parse(base), gitOidSchema.parse(head)) === base;
    } catch (error) {
      if (error instanceof DesignError && error.code === 'git_target_not_found') return false;
      throw error;
    }
  }

  async projectMetadata(profile: GitProfile, source: RepoSelection, oid: string, paths: readonly string[], signal: AbortSignal) {
    const client = await this.verifiedClient(profile, signal);
    const repo = await client.repository(source.repositoryId, source.repositoryPath);
    for (const file of paths) {
      try { return await client.projectMetadata(repo, oid, file); }
      catch (error) {
        if (!(error instanceof DesignError && error.code === 'git_target_not_found')) throw error;
      }
    }
  }

  async projectInventory(profile: GitProfile, source: RepoSelection, oid: string, subdir: string, signal: AbortSignal) {
    const client = await this.verifiedClient(profile, signal);
    const repo = await client.repository(source.repositoryId, source.repositoryPath);
    return client.projectInventory(repo, oid, subdir);
  }

  async resolveSource(profile: GitProfile, input: GitSource, signal: AbortSignal) {
    const client = await this.verifiedClient(profile, signal);
    const repo = await client.repository(input.repositoryId, input.repositoryPath);
    const branch = await client.branch(repo, input.branch);
    if (branch.name !== input.branch) throw gitTargetMissing();
    return { binding: { ...input, repositoryPath: repo.path }, oid: branch.oid };
  }

  async resolveImport(profile: GitProfile, input: GitSource, writable: boolean, signal: AbortSignal) {
    try {
      return await (writable ? this.resolveBinding(profile, input, signal) : this.resolveSource(profile, input, signal));
    } catch (error) {
      if (!(error instanceof DesignError) || error.code !== 'git_target_not_found') throw error;
      const { client, repo, tokenPermission } = await this.resolveRepository(profile, input, signal);
      if (input.branch !== emptyBranch(repo)) throw error;
      const page = await client.branches(repo, 1);
      if (page.items.length || page.nextPage) throw error;
      this.requireFirstBranchWrite(repo, tokenPermission);
      return { binding: { ...input, repositoryPath: repo.path }, oid: absentGitBranch };
    }
  }

  async resolveUiPackage(profile: GitProfile, input: GitSource, initialize: boolean, signal: AbortSignal) {
    try {
      return await this.resolveSource(profile, input, signal);
    } catch (error) {
      if (!initialize || !(error instanceof DesignError) || error.code !== 'git_target_not_found') throw error;
      const { repo, tokenPermission } = await this.resolveRepository(profile, input, signal);
      this.requireFirstBranchWrite(repo, tokenPermission);
      return { binding: { ...input, repositoryPath: repo.path }, oid: absentGitBranch };
    }
  }

  async resolveBinding(profile: GitProfile, input: GitBindingInput, signal?: AbortSignal) {
    const { client, repo, tokenPermission } = await this.resolveRepository(profile, input, signal);
    if (tokenPermission === 'read') {
      throw new DesignError(gitlabTokenScopeRequired.code, gitlabTokenScopeRequired.message);
    }
    if (input.createBranch) {
      this.requireFirstBranchWrite(repo, tokenPermission);
      const page = await client.branches(repo, 1);
      if (page.items.length || page.nextPage) throw new DesignError('git_binding_conflict', 'A first branch requires an empty Git repository.');
      return { binding: { ...input, repositoryPath: repo.path }, oid: absentGitBranch };
    }
    const branch = this.effectiveBranch(repo, await client.branch(repo, input.branch), tokenPermission);
    if (branch.name !== input.branch) throw gitTargetMissing();
    if (branch.protected) throw new DesignError('git_branch_protected', 'The selected Git branch is protected.');
    if (branch.permission === 'read') throw new DesignError('git_read_only', 'The selected Git destination is read-only.');
    return { binding: { ...input, repositoryPath: repo.path }, oid: branch.oid };
  }

  private requireFirstBranchWrite(repo: GitRepository, tokenPermission: GitProfile['tokenPermission']) {
    if (tokenPermission === 'read') throw new DesignError(gitlabTokenScopeRequired.code, gitlabTokenScopeRequired.message);
    if (repo.archived || repo.permission !== 'write') throw new DesignError('git_read_only', 'The selected Git destination is read-only.');
  }

  async verifyDestination(profile: GitProfile, input: RepoSelection): Promise<void> {
    const repo = await this.verifyReadableDestination(profile, input);
    if (repo.archived || repo.permission === 'read' || profile.tokenPermission === 'read') {
      throw new DesignError('git_read_only', 'The selected Git destination is read-only.');
    }
  }

  async verifyReadableDestination(profile: GitProfile, input: RepoSelection, signal?: AbortSignal) {
    const client = await this.verifiedClient(profile, signal);
    const repo = await client.repository(input.repositoryId, input.repositoryPath);
    if (repo.id !== input.repositoryId || repo.path !== input.repositoryPath) throw gitTargetMissing();
    return repo;
  }

  private async resolveRepository(profile: GitProfile, selection: RepoSelection, signal?: AbortSignal) {
    const client = await this.verifiedClient(profile, signal);
    const [repo, tokenPermission] = await Promise.all([client.repository(selection.repositoryId, selection.repositoryPath), readTokenPermission(client)]);
    return { client, repo, tokenPermission };
  }

  private effectiveBranch(repo: GitRepository, branch: GitBranch, tokenPermission: GitProfile['tokenPermission']): GitBranch {
    const permission = tokenPermission === 'read' || repo.archived || repo.permission === 'read' || branch.permission === 'read'
      ? 'read' : branch.permission === 'write' ? 'write' : repo.permission;
    return { ...branch, permission };
  }
}
