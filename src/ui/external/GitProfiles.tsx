import { useState } from "react";
import { z } from "zod";
import {
  externalIntegrationApi, gitProfileSchema, gitProfilesSchema, type GitProfile, type GitProfileInput,
} from "../../contracts/external-integrations.js";
import { Badge, Button, Icon } from "../primitives.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import { AccountDialog, AccountError, AccountIconButton, AccountLoader } from "./AccountControls.js";
import { AccountHeading } from "./AccountShell.js";
import { useAccountRequest, versionHeaders } from "./account-api.js";
import { projectCountText, useAccountText, type AccountText } from "./account-copy.js";
import { useAccountAction, useAccountResource } from "./account-resource.js";
import { gitProviderNames, ProfileDialog } from "./GitProfileDialog.js";

const route = externalIntegrationApi.profiles;
const removed = z.null();

function replaceProfile(profiles: GitProfile[] | undefined, saved: GitProfile): GitProfile[] {
  if (!profiles?.some(profile => profile.id === saved.id)) return [...(profiles ?? []), saved];
  return profiles.map(profile => profile.id === saved.id ? saved : profile);
}

export function gitVerificationLabel(profile: GitProfile, text: AccountText): string {
  switch (profile.verification) {
    case "verified":
      if (profile.tokenPermission === "read") return text("gitReadOnly");
      if (profile.provider === "gitlab" && profile.tokenPermission === null) return text("gitlabTokenScopeUnchecked");
      return text("gitVerified");
    case "credentials": return text("gitCredentials");
    case "permission": return text("gitPermissions");
    case "rate_limited": return text("gitRateLimited");
    case "network": return text("integrationNetwork");
    case "destination": return text("integrationDestination");
  }
}

export function GitProfiles({ csrf }: { csrf: string }) {
  const text = useAccountText();
  const request = useAccountRequest();
  const { language } = useWorkbenchLanguage();
  const [editing, setEditing] = useState<{ existing?: GitProfile }>();
  const [deleting, setDeleting] = useState<GitProfile>();
  const [status, setStatus] = useState<string>();
  const action = useAccountAction();
  const state = useAccountResource(route, gitProfilesSchema);
  const busy = action.busy || state.pending;

  function recheck(profile: GitProfile) {
    setStatus(undefined);
    void action.run(async () => {
      const result = await request(route + "/" + profile.id + "/verify", gitProfileSchema, {
        csrf, method: "POST", headers: versionHeaders(profile.version), body: {},
      });
      setStatus(gitVerificationLabel(result, text));
      state.update(profiles => replaceProfile(profiles, result));
    });
  }

  async function remove(profile: GitProfile) {
    await state.mutate(profiles => profiles?.filter(item => item.id !== profile.id), () => request(route + "/" + profile.id, removed, {
      csrf, method: "DELETE", headers: versionHeaders(profile.version), body: {},
    }));
    setDeleting(undefined);
    setStatus(undefined);
  }

  async function save(input: GitProfileInput) {
    const existing = editing?.existing;
    const changeLabel = (profiles: GitProfile[] | undefined) => existing
      ? profiles?.map(profile => profile.id === existing.id ? { ...profile, label: input.label } : profile) : profiles;
    await state.mutate(changeLabel, () => request(existing ? route + "/" + existing.id : route, gitProfileSchema, {
      csrf, method: existing ? "PATCH" : "POST", headers: existing ? versionHeaders(existing.version) : undefined, body: input,
    }), replaceProfile);
    setEditing(undefined);
    setStatus(undefined);
  }

  return <>
    <AccountHeading title={text("integrations")} action={
      <Button variant="primary" icon="plus" disabled={busy} onClick={() => setEditing({})}>{text("addGitProfile")}</Button>
    } />
    <section className="git-profiles" aria-label={text("gitProfile")}>
      {state?.data ? state.data.length ? <ul className="git-profile-list">{state.data.map(profile => {
        const label = gitVerificationLabel(profile, text);
        const verified = profile.verification === "verified";
        const showStatus = !verified || profile.provider === "gitlab" && profile.tokenPermission !== "write";
        const tone = verified ? "account-muted" : "account-error";
        return <li className="git-profile-row" key={profile.id}>
          <div className="git-profile-copy"><strong>{profile.label}</strong>
            <small>{gitProviderNames[profile.provider]} · {new URL(profile.baseOrigin).host}</small>
            {showStatus && <small className={tone}>{label}</small>}
          </div>
          <div className="git-profile-status">
            <Badge>{projectCountText(profile.bindingCount, language)}</Badge>
            <span className={showStatus ? tone : "git-verified"} role="img" aria-label={label}
              data-tooltip={profile.tokenPermission === "read" ? text("gitlabTokenScopeRequired") : label}>
              <Icon name={showStatus ? "info" : "check"} size={14} />
            </span>
          </div>
          <div className="git-profile-actions">
            <AccountIconButton label={text("verifyProfile")} icon="refresh" disabled={busy} onClick={() => recheck(profile)} />
            <AccountIconButton label={text("editGitProfile")} icon="pencil" disabled={busy} onClick={() => setEditing({ existing: profile })} />
            <AccountIconButton label={text("deleteGitProfile")} icon="trash" danger disabled={busy} onClick={() => setDeleting(profile)} />
          </div>
        </li>;
      })}</ul> : <p className="account-muted">{text("gitProfilesEmpty")}</p> : <AccountLoader failure={state?.failure} />}
      <AccountError failure={action.failure} />
      {status && <p role="status" className="account-muted">{status}</p>}
    </section>
    {editing && <ProfileDialog existing={editing.existing} onClose={() => setEditing(undefined)} onSubmit={save} />}
    {deleting && <AccountDialog title={text("deleteGitProfile")} actionLabel={text("remove")} danger
      disabled={deleting.bindingCount > 0} onClose={() => setDeleting(undefined)} onSubmit={() => remove(deleting)}>
      <p><strong>{deleting.label}</strong></p>
      <p className="account-muted">{text(deleting.bindingCount ? "gitProfileInUse" : "deleteGitProfileHelp")}</p>
    </AccountDialog>}
  </>;
}
