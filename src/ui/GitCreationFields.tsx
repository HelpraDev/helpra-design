import { uiLibraryErrors } from '../contracts/system-ui-library.js';
import { useState } from "react";
import { createPortal } from "react-dom";
import { externalIntegrationApi, gitImportSystemRequired, gitProfileSchema, gitSubdirSchema, type GitSourceKind } from "../contracts/external-integrations.js";
import { ApiError } from "./ApiError.js";
import type { DesignClient } from "./api.js";
import { CustomCombobox, CustomSelect, type SelectOption } from "./CustomSelect.js";
import { CreationField } from "./CreationField.js";
import { MotionSegmentedControl } from "./MotionSelection.js";
import { Button, Icon } from "./primitives.js";
import { accountError, useAccountText } from "./external/account-copy.js";
import { ExternalAuthError } from "./external/api.js";
import { ProfileDialog } from "./external/GitProfileDialog.js";
import type { GitCreationSource } from "./useGitCreationSource.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import "./git-creation.css";

export type CreationMode = "new" | "git";

export function GitCreationMode({ mode, disabled, onChange, gitOnly = false }: {
  mode: CreationMode; disabled: boolean; gitOnly?: boolean; onChange: (mode: CreationMode) => void;
}) {
  const { t } = useWorkbenchLanguage();
  return <CreationField icon="layers" label={t("creationMode")}>
    <MotionSegmentedControl<CreationMode> className={gitOnly ? "git-creation-mode git-creation-mode-single" : "git-creation-mode"} aria-label={t("creationMode")} value={mode} onChange={onChange}
    options={[
      ...(gitOnly ? [] : [{ value: "new" as const, label: t("localSource"), disabled }]),
      { value: "git", label: t("fromGit"), disabled },
    ]} />
  </CreationField>;
}

function addPages(options: SelectOption[], page: number, next: number | null | undefined, text: ReturnType<typeof useAccountText>) {
  if (page > 1) options.push({ value: "page:" + (page - 1), label: text("previous") });
  if (next) options.push({ value: "page:" + next, label: text("next") });
  return options;
}

function choose(value: string, page: (number: number) => void, select: (value: string) => void) {
  if (value.startsWith("page:")) page(Number(value.slice(5)));
  else select(value.slice(5));
}

export function useGitCreationError() {
  const { t } = useWorkbenchLanguage();
  const text = useAccountText();
  return (error: unknown) => {
    if (error instanceof ApiError) {
      const message = error.code === uiLibraryErrors.required ? t("uiLibraryRequired")
        : error.code === uiLibraryErrors.mismatch ? t("uiLibraryPackageMismatch")
        : error.code === uiLibraryErrors.localForbidden ? t("uiLibraryLocalForbidden")
        : error.code === uiLibraryErrors.unlinkRequired ? t("uiLibraryRequiredUnlink")
        : error.code === uiLibraryErrors.invalidSubdir ? t("gitInvalidFolder")
        : error.code === "project_name_conflict" ? t("gitProjectNameTaken")
        : error.code === gitImportSystemRequired.code ? t("gitSystemRequired")
        : error.code === "missing_design_system" ? t("gitSystemUnavailable")
        : ["missing_reference", "invalid_input"].includes(error.code) ? t("gitInvalidSource")
        : accountError(new ExternalAuthError(error.code), text, error.message);
      return message + " (" + [error.status && "HTTP " + error.status, error.code].filter(Boolean).join(", ") + ")";
    }
    return t("gitImportFailed");
  };
}

function RetryGitRead({ label, resource, disabled }: {
  label: string; resource: { lastFailure?: unknown; refresh(force?: boolean): Promise<void> }; disabled: boolean;
}) {
  const { t } = useWorkbenchLanguage();
  const [retrying, setRetrying] = useState(false);
  if (!resource.lastFailure) return null;
  return <Button className="git-retry" type="button" variant="ghost" aria-label={t("retry") + " · " + label}
    disabled={disabled || retrying} onClick={() => {
      setRetrying(true);
      void resource.refresh(true).finally(() => setRetrying(false));
    }}>{t("retry")}</Button>;
}

export function GitCreationFields({ client, git, kind, busy, uiLibrary = false }: {
  client: DesignClient; git: GitCreationSource; kind: GitSourceKind; busy: boolean; uiLibrary?: boolean;
}) {
  const { t } = useWorkbenchLanguage();
  const text = useAccountText();
  const [adding, setAdding] = useState(false);
  const local = client.identity?.mode === "local";
  const profileOptions = git.profiles.data?.map(profile => ({
    value: profile.id, label: profile.label, disabled: profile.verification !== "verified",
  })) ?? [];
  const repoItems = git.repos.data?.items ?? [];
  const branchItems = git.branches.data?.items ?? [];
  const repoOptions = repoItems.map(repo => ({ value: "item:" + repo.id, label: repo.path }));
  if (git.repository && !repoItems.some(repo => repo.id === git.repository?.id)) {
    repoOptions.unshift({ value: "item:" + git.repository.id, label: git.repository.path });
  }
  const branchOptions: SelectOption[] = branchItems.map(item => ({
    value: "item:" + item.name, label: item.name,
    description: item.name === git.repository?.defaultBranch ? text("gitDefaultBranch") : undefined,
  }));
  if (git.branch && !branchItems.some(item => item.name === git.branch)) {
    branchOptions.unshift({ value: "item:" + git.branch, label: git.branch,
      description: git.branch === git.repository?.defaultBranch ? text("gitDefaultBranch") : undefined });
  }
  const hint = (selected: boolean, state: { loading: boolean; failure?: { error: unknown } }, empty: string) =>
    state.failure ? t("gitListFailed") : state.loading ? text("loading") : selected ? empty : t("gitChoose");
  const folderStatus = git.folders.failure ? t("gitHintsUnavailable")
    : git.folders.data?.truncated ? t("gitHintsTruncated")
    : git.folders.data?.items.length === 0 ? t("gitHintsEmpty") : undefined;
  const invalidPath = !gitSubdirSchema.safeParse(git.subdir).success;
  const folders = git.folders.data;
  const exactFolder = git.folder.failure ? undefined : git.folder.data?.items[0];
  const folderItems = [...(exactFolder ? [exactFolder] : []), ...(folders?.items ?? [])];
  const newFolder = !invalidPath && git.subdir && folders && !git.folders.failure && (!folders.truncated || git.folder.data && !git.folder.failure) &&
    !folderItems.some(item => item.path === git.subdir) ? t("gitNewFolder").replace("%1", git.subdir) : undefined;
  const pathHint = exactFolder ? t("gitFolderFound").replace("%1", exactFolder.path)
    : git.folder.failure ? t("gitHintsUnavailable") : newFolder || folderStatus;

  const folderLabel = uiLibrary ? t("uiLibraryGitFolder") : text("gitSubdir");
  const folderHint = uiLibrary ? t(git.repository ? "uiLibraryGitFolderRoot" : "uiLibraryGitFolderChooseRepo") : t("gitFolderHint");

  return <div className="git-source-fields">
    <CreationField icon="link" label={t("gitCreationProfile")}>
      <CustomSelect appearance="inline" aria-label={t("gitCreationProfile")} value={git.profileId} options={profileOptions} onChange={git.chooseProfile}
        disabled={busy || !profileOptions.some(item => !item.disabled)}
        placeholder={hint(true, git.profiles, profileOptions.length ? t("gitChoose") : text("gitProfilesEmpty"))} />
      <RetryGitRead label={t("gitCreationProfile")} resource={git.profiles} disabled={busy} />
      {local && <Button className="git-add-profile" type="button" variant="ghost" disabled={busy} onClick={() => setAdding(true)}>
        {text("createGitProfile")}
      </Button>}
      {!!profileOptions.length && !profileOptions.some(item => !item.disabled) && <small className="muted">{t("gitNoVerifiedProfiles")}</small>}
    </CreationField>
    <CreationField icon="code" label={text("repository")}><CustomSelect appearance="inline" aria-label={text("repository")} value={git.repository && "item:" + git.repository.id}
      options={addPages(repoOptions, git.repoPage, git.repos.data?.nextPage, text)}
      placeholder={hint(Boolean(git.profile), git.repos, repoOptions.length ? t("gitChoose") : text("gitRepoEmpty"))}
      disabled={busy || !git.profile || !repoOptions.length && git.repoPage === 1 && !git.repos.data?.nextPage}
      onChange={value => choose(value, git.setRepoPage, id => git.chooseRepo(repoItems.find(repo => repo.id === id) ?? git.repository))} />
      <RetryGitRead label={text("repository")} resource={git.repos} disabled={busy} />
    </CreationField>
    <CreationField icon="gitBranch" label={text("branch")}><CustomSelect appearance="inline" aria-label={text("branch")} value={git.branch && "item:" + git.branch}
      options={addPages(branchOptions, git.branchPage, git.branches.data?.nextPage, text)}
      placeholder={hint(Boolean(git.repository), git.branches, text("gitBranchEmpty"))}
      disabled={busy || !git.repository || !branchOptions.length && git.branchPage === 1 && !git.branches.data?.nextPage}
      onChange={value => choose(value, git.setBranchPage, git.chooseBranch)} />
      {git.emptyBranch && <small>{t("gitFirstSnapshot")}</small>}
      <RetryGitRead label={text("branch")} resource={git.branches} disabled={busy} />
    </CreationField>
    <CreationField icon="folder" label={folderLabel}><CustomCombobox className="git-folder-field" popupHeight={104} aria-label={folderLabel} value={git.subdir} maxLength={512}
      disabled={busy || !git.branch} placeholder={uiLibrary ? "packages/ui" : t("gitFolderPlaceholder")} onChange={git.setSubdir}
      description={<><small>{folderHint}</small>{(invalidPath || pathHint) &&
        <small>{invalidPath ? t("gitInvalidFolder") : pathHint}</small>}</>} aria-invalid={invalidPath || undefined}
      options={folderItems.filter(item => item.path || item.manifest).map(({ path, manifest }) => ({
        value: path, label: path || text("gitRoot"),
        icon: <Icon name="folder" size={16} className="git-folder-option-icon" />,
        meta: manifest && <small className="git-manifest-tag">{t(kind === "project" ? "gitProjectManifest" : "gitSystemManifest")}</small>,
      }))} />
      <RetryGitRead label={folderLabel} resource={git.folder.failure ? git.folder : git.folders} disabled={busy} />
    </CreationField>
    {adding && createPortal(<div onSubmit={event => event.stopPropagation()}>
      <ProfileDialog onClose={() => setAdding(false)} onSubmit={async input => {
        try {
          const profile = await client.requestJson(externalIntegrationApi.profiles, { method: "POST", body: input }, gitProfileSchema);
          git.profiles.update(current => [...(current ?? []), profile]);
          git.chooseProfile(profile.id);
          setAdding(false);
        } catch (error) {
          if (error instanceof ApiError) throw new ExternalAuthError(error.code);
          throw error;
        }
      }} />
    </div>, document.body)}
  </div>;
}
