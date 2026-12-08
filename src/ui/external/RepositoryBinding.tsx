import { Input } from "@helpra/ui/primitives";
import { useId, useState } from "react";
import {
  absentGitBranch, externalIntegrationApi, gitBindingInputSchema, gitBindingViewSchema, gitBranchPageSchema, gitProfilesSchema, gitRepositoryPageSchema,
  type GitBindingView, type GitProfile, type GitRepository,
} from "../../contracts/external-integrations.js";
import { CustomSelect, type SelectOption } from "../CustomSelect.js";
import { Button } from "../primitives.js";
import { AccountDialog, AccountError, AccountField, AccountIconButton, AccountLoader } from "./AccountControls.js";
import { useAccountRequest, versionHeaders } from "./account-api.js";
import { useAccountText, type AccountText } from "./account-copy.js";
import { useAccountAction, useAccountResource } from "./account-resource.js";
import { BindingSyncActions, BindingSyncStatus, gitStatusPollMs } from "./GitSyncStatus.js";
import { gitVerificationLabel } from "./GitProfiles.js";
import { publicSandbox } from "../publicSandbox.js";

type Choice = Pick<GitRepository, "id" | "path">;
const pageOption = "page:";
const choiceOption = "choice:";

function pagedOptions(options: SelectOption[], page: number, nextPage: number | null | undefined, text: AccountText) {
  if (page > 1) options.push({ value: pageOption + (page - 1), label: text("previous") });
  if (nextPage) options.push({ value: pageOption + nextPage, label: text("next") });
  return options;
}
function choose(value: string, onPage: (page: number) => void, onChoice: (choice: string) => void) {
  if (value.startsWith(pageOption)) onPage(Number(value.slice(pageOption.length)));
  else onChoice(value.slice(choiceOption.length));
}

function GitField({ label, value, options, onChange, disabled, placeholder, flat }: {
  label: string; value: string; options: SelectOption[]; onChange: (value: string) => void;
  disabled?: boolean; placeholder: string; flat?: boolean;
}) {
  const id = useId();
  return <div className="account-field">
    <label htmlFor={id}>{label}</label>
    <CustomSelect id={id} aria-label={label} value={value} onChange={onChange} options={options}
      placeholder={placeholder} disabled={disabled} className={flat ? "project-git-flat" : "account-git-branch"} />
  </div>;
}

export function RepositoryBinding({ projectKey, csrf }: { projectKey: string; csrf: string }) {
  const path = externalIntegrationApi.binding(projectKey);
  const current = useAccountResource(path, gitBindingViewSchema, 0, { pollMs: publicSandbox ? undefined : gitStatusPollMs });
  const profiles = useAccountResource(externalIntegrationApi.profiles, gitProfilesSchema);
  const view = current.data;
  if (!view || !profiles?.data) return <AccountLoader failure={current?.failure ?? profiles?.failure} />;
  return <BindingFields key={view.version} view={view} profiles={profiles.data} csrf={csrf} path={path}
    onSaved={saved => current.update(() => saved)} refreshSync={() => void current.refresh(true)} />;
}

function BindingFields({ view, profiles, csrf, path, onSaved, refreshSync }: {
  view: GitBindingView; profiles: GitProfile[]; csrf: string; path: string; onSaved: (view: GitBindingView) => void; refreshSync: () => void;
}) {
  const text = useAccountText();
  const request = useAccountRequest();
  const saved = view.binding;
  const queueBusy = Boolean(saved?.pending || saved?.errorCode === "git_source_reconciliation");
  const [profileId, setProfile] = useState(saved?.profileId ?? "");
  const [repository, setRepository] = useState<Choice | undefined>(saved ? { id: saved.repositoryId, path: saved.repositoryPath } : undefined);
  const [branch, setBranch] = useState(saved?.branch ?? "");
  const [subdir, setSubdir] = useState(saved?.subdir ?? "");
  const [editingSubdir, setEditingSubdir] = useState(false);
  const [disconnect, setDisconnect] = useState(false);
  const [repoPage, setRepoPage] = useState(1);
  const [branchPage, setBranchPage] = useState(1);
  const [refresh, setRefresh] = useState(0);
  const action = useAccountAction();
  const profile = profiles.find(item => item.id === profileId);
  const profilePath = profile?.verification === "verified" ? externalIntegrationApi.profiles + "/" + profileId : undefined;
  const repos = useAccountResource(profilePath && profilePath + "/repositories?page=" + repoPage, gitRepositoryPageSchema, refresh);
  const branches = useAccountResource(profilePath && repository ? profilePath + "/branches?" + new URLSearchParams({
    page: String(branchPage), repositoryId: repository.id, repositoryPath: repository.path,
  }) : undefined, gitBranchPageSchema, refresh);

  const emptyRepository = branchPage === 1 && branches?.data?.items.length === 0 && !branches.data.nextPage;
  const creatingBranch = emptyRepository && (!saved || repository?.id !== saved.repositoryId || saved.expectedRemoteOid === absentGitBranch);
  const changed = profileId !== (saved?.profileId ?? "") || repository?.id !== saved?.repositoryId ||
    branch !== (saved?.branch ?? "") || subdir !== (saved?.subdir ?? "");
  const selection = gitBindingInputSchema.safeParse({
    profileId, repositoryId: repository?.id, repositoryPath: repository?.path, branch, subdir,
    ...(creatingBranch ? { createBranch: true } : {}),
  });
  const failure = repos?.failure ?? branches?.failure;
  const repoOptions = repos?.data?.items.map(repo => ({
    label: repo.path, value: choiceOption + repo.id, disabled: repo.archived || repo.permission === "read",
    description: repo.archived ? text("gitArchived") : repo.permission === "read" ? text("gitReadOnly") : repo.defaultBranch && `${text("gitDefaultBranch")} · ${repo.defaultBranch}` || undefined,
  })) ?? [];
  if (repository && !repoOptions.some(option => option.value === choiceOption + repository.id)) {
    repoOptions.unshift({ value: choiceOption + repository.id, label: repository.path, description: undefined, disabled: false });
  }
  const branchOptions = branches?.data?.items.map(item => ({
    label: item.name, value: choiceOption + item.name, disabled: item.protected || item.permission === "read",
    description: item.protected ? text("gitBranchProtected") : item.permission === "read" ? text("gitReadOnly") : undefined,
  })) ?? [];
  if (branch && !branchOptions.some(option => option.value === choiceOption + branch)) {
    branchOptions.unshift({ value: choiceOption + branch, label: branch, description: undefined, disabled: false });
  }

  function selectProfile(id: string) {
    if (id === profileId) return;
    setProfile(id); setRepoPage(1); setRepository(undefined); setBranchPage(1); setBranch("");
  }

  function selectRepo(id: string) {
    const item = repos?.data?.items.find(repo => repo.id === id);
    if (!item || id === repository?.id) return;
    setRepository({ id: item.id, path: item.path }); setBranchPage(1); setBranch("");
  }

  function reset() {
    setProfile(saved?.profileId ?? "");
    setRepository(saved ? { id: saved.repositoryId, path: saved.repositoryPath } : undefined);
    setBranch(saved?.branch ?? ""); setSubdir(saved?.subdir ?? "");
    setRepoPage(1); setBranchPage(1); setEditingSubdir(false);
  }

  async function save() {
    if (!selection.success) return;
    onSaved(await request(path, gitBindingViewSchema, {
      csrf, method: "PUT", headers: versionHeaders(view.version), body: selection.data,
    }));
  }

  async function removeBinding() {
    onSaved(await request(path, gitBindingViewSchema, {
      csrf, method: "DELETE", headers: versionHeaders(view.version), body: {},
    }));
  }

  const repoPlaceholder = repos.data?.items.length === 0 ? text("gitRepoEmpty") : "—";
  const branchPlaceholder = branches.data?.items.length === 0 ? text("gitBranchEmpty") : "—";
  return <section className="project-git" aria-label={text("gitProfile")}>
    <div className="account-git-slot">
      <GitField label={text("gitProfile")} flat value={profileId} disabled={action.busy || queueBusy || profiles.length === 0}
        placeholder={text("gitEmpty")} onChange={selectProfile} options={profiles.map(item => ({
          value: item.id, label: item.label, disabled: item.verification !== "verified",
          description: item.verification !== "verified" || item.tokenPermission === "read" ? gitVerificationLabel(item, text) : undefined,
        }))} />
      <GitField label={text("repository")} flat value={repository ? choiceOption + repository.id : ""}
        disabled={action.busy || queueBusy || !repos?.data} placeholder={repoPlaceholder} onChange={value => choose(value, setRepoPage, selectRepo)}
        options={pagedOptions(repoOptions, repoPage, repos?.data?.nextPage, text)} />
      {creatingBranch ? <AccountField label={text("branch")}>
        <Input containerClassName="design-inline-field" className="account-git-branch-input" value={branch} placeholder="main" maxLength={255} aria-label={text("gitFirstBranch")}
          disabled={action.busy || queueBusy} onChange={event => setBranch(event.target.value)} />
      </AccountField> : <GitField label={text("branch")} value={branch ? choiceOption + branch : ""}
        disabled={action.busy || queueBusy || !branches?.data} placeholder={branchPlaceholder} onChange={value => choose(value, setBranchPage, setBranch)}
        options={pagedOptions(branchOptions, branchPage, branches?.data?.nextPage, text)} />}
    </div>
    {(changed || editingSubdir) ? <div className="project-git-edit">
      <AccountField label={text("gitSubdir")}>
        <Input containerClassName="design-inline-field" value={subdir} onChange={event => setSubdir(event.target.value)} maxLength={512} placeholder={text("gitRoot")} />
      </AccountField>
      <div className="account-row-actions">
        <Button onClick={reset} disabled={action.busy}>{text("cancel")}</Button>
        <Button variant="primary" disabled={queueBusy || !changed || !selection.success || profile?.verification !== "verified" || action.busy}
          onClick={() => void action.run(save)}>{text("save")}</Button>
      </div>
    </div> : saved && <div className="project-git-status">
      <BindingSyncStatus status={saved} subdir={saved.subdir} />
      <AccountIconButton label={text("gitEditSubdir")} icon="pencil" disabled={queueBusy} onClick={() => setEditingSubdir(true)} />
      <AccountIconButton label={text("gitDisconnect")} icon="trash" danger disabled={queueBusy} onClick={() => setDisconnect(true)} />
    </div>}
    {!publicSandbox && saved && !changed && !editingSubdir && <BindingSyncActions binding={saved} version={view.version} path={path} csrf={csrf} refresh={refreshSync} />}
    {profile && profile.verification !== "verified" && <p className="account-muted">{text("gitVerifiedNeeded")}</p>}
    {profile?.tokenPermission === "read" && <p className="account-muted">{text("gitlabTokenScopeRequired")}</p>}
    <AccountError failure={action.failure ?? failure} />
    {failure && <Button variant="ghost" onClick={() => setRefresh(value => value + 1)}>{text("integrationRetry")}</Button>}
    {disconnect && <AccountDialog title={text("gitDisconnect")} actionLabel={text("gitDisconnect")} danger
      onClose={() => setDisconnect(false)} onSubmit={removeBinding}>
      <p className="account-muted">{text("gitDisconnectHelp")}</p>
    </AccountDialog>}
  </section>;
}
