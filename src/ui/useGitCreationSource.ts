import { browserUuid } from '../shared/browser-uuid.js';
import { useCallback, useEffect, useRef, useState } from "react";
import type { z } from "zod";
import {
  externalIntegrationApi, gitBranchPageSchema, gitFoldersSchema, gitProfilesSchema, gitRepositoryPageSchema,
  gitSourceSchema, gitSubdirSchema, type GitBranchPage, type GitRepository, type GitSourceKind, type GitSource,
} from "../contracts/external-integrations.js";
import type { DesignClient } from "./api.js";
import { useCachedResource } from "./external/resource-cache.js";

function useGitRead<T>(client: DesignClient, path: string | undefined, schema: z.ZodType<T>) {
  const read = useCallback((signal: AbortSignal) => client.requestJson(path ?? "", { method: "GET", signal }, schema),
    [client, path, schema]);
  return useCachedResource(path, schema, read, 0, undefined, 0, true, true);
}

function suggestedName(repository: GitRepository | undefined, subdir: string, limit: number) {
  if (!repository) return "";
  const folder = gitSubdirSchema.safeParse(subdir);
  const path = folder.success && folder.data ? folder.data : repository.path;
  const leaf = path.split("/").at(-1) ?? "";
  const words = leaf.replace(/[_-]+/gu, " ").trim() || leaf;
  return (words.charAt(0).toUpperCase() + words.slice(1)).slice(0, limit);
}

export function creationBranch(selected: string | undefined, repository: GitRepository | undefined, page: GitBranchPage | undefined) {
  return selected ?? page?.emptyBranch ?? repository?.defaultBranch ?? "";
}

export function useGitCreationSource(client: DesignClient, kind: GitSourceKind, enabled: boolean, initial?: GitSource) {
  const [profileId, setProfileId] = useState(initial?.profileId ?? "");
  const [repoPage, setRepoPage] = useState(1);
  const [branchPage, setBranchPage] = useState(1);
  const [repository, setRepository] = useState<GitRepository | undefined>(() => initial && ({ id: initial.repositoryId, path: initial.repositoryPath,
    defaultBranch: null, archived: false, permission: "unknown" }));
  const [selectedBranch, setSelectedBranch] = useState(initial?.branch);
  const [subdir, setSubdir] = useState(initial?.subdir ?? "");
  const importIds = useRef(new Map<string, string>());
  const base = enabled ? externalIntegrationApi.profiles : undefined;
  const profiles = useGitRead(client, base, gitProfilesSchema);
  const profile = profiles.data?.find(item => item.id === profileId && item.verification === "verified");
  const endpoint = base && profile ? base + "/" + profile.id : undefined;
  const repos = useGitRead(client, endpoint && endpoint + "/repositories?page=" + repoPage, gitRepositoryPageSchema);
  const selection = repository ? { repositoryId: repository.id, repositoryPath: repository.path } : undefined;
  const branches = useGitRead(client, endpoint && selection ? endpoint + "/branches?" + new URLSearchParams({
    ...selection, page: String(branchPage),
  }) : undefined, gitBranchPageSchema);
  const emptyBranch = branches.data?.emptyBranch;
  const branch = creationBranch(selectedBranch, repository, branches.data);
  const foldersUrl = endpoint && selection && branch && !emptyBranch ? endpoint + "/folders?" + new URLSearchParams({
    ...selection, branch, kind,
  }) : undefined;
  const folders = useGitRead(client, foldersUrl, gitFoldersSchema);
  const inspect = foldersUrl && profile?.provider === "gitlab" && folders.data?.truncated && subdir &&
    gitSubdirSchema.safeParse(subdir).success && !folders.data.items.some(item => item.path === subdir)
    ? foldersUrl + "&" + new URLSearchParams({ subdir }) : undefined;
  const [settled, setSettled] = useState<string>();
  useEffect(() => {
    const timer = setTimeout(() => setSettled(inspect), 250);
    return () => clearTimeout(timer);
  }, [inspect]);
  const folder = useGitRead(client, inspect && inspect === settled ? inspect : undefined, gitFoldersSchema);
  const parsed = gitSourceSchema.safeParse({ profileId, ...selection, branch, subdir });

  function importPayload<T extends object>(draft: T) {
    const key = JSON.stringify(draft);
    const requestId = importIds.current.get(key) ?? browserUuid();
    importIds.current.set(key, requestId);
    return { ...draft, requestId };
  }

  function chooseBranch(value?: string) {
    setSelectedBranch(value);
    setSubdir("");
  }

  function chooseRepo(value?: GitRepository) {
    setRepository(value);
    setBranchPage(1);
    chooseBranch();
  }

  function chooseProfile(value: string) {
    setProfileId(value);
    setRepoPage(1);
    chooseRepo();
  }

  return {
    source: endpoint && parsed.success ? parsed.data : undefined,
    suggestedName: enabled ? suggestedName(repository, subdir, kind === "project" ? 120 : 200) : "",
    profile, profileId, profiles, repos, branches, folders, folder, repository, branch, emptyBranch, subdir, repoPage, branchPage, importPayload,
    setRepoPage, setBranchPage, setSubdir, chooseProfile, chooseRepo, chooseBranch,
  };
}

export type GitCreationSource = ReturnType<typeof useGitCreationSource>;
