import { z } from "zod";
import { Button as UiButton } from "@helpra/ui/primitives";
import type { DesignClient } from '../api.js';
import { useEditorSignal } from './editor-events.js';
import { useState } from "react";
import {
  absentGitBranch, externalIntegrationApi, gitBindingViewSchema, gitSyncStatusSchema, type GitBindingView, type GitSyncStatus,
} from "../../contracts/external-integrations.js";
import { revisionSchema } from "../../contracts/common.schemas.js";
import { Button, Icon } from "../primitives.js";
import { AccountDialog, AccountError } from "./AccountControls.js";
import { accountRequest, versionHeaders } from "./account-api.js";
import { accountError, useAccountText } from "./account-copy.js";
import { useAccountAction, useAccountResource } from "./account-resource.js";
import { ExternalAuthError } from "./api.js";
import { accountHref } from "./AccountLink.js";
import { ButtonLink } from "../ButtonLink.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import { GitConflictReason } from "../GitConflictReason.js";

export const gitStatusPollMs = 2000;
const statusLabels = {
  waiting: "gitWaiting", saved: "gitSaved", syncing: "gitSyncing", synced: "gitSynced", blocked: "gitBlocked",
} as const;
const projectStatusSchema = gitSyncStatusSchema.nullable();
const currentRevisionSchema = z.strictObject({ contentRevision: revisionSchema });

export function ProjectGitStatus({ client, projectKey, admin, refresh }: { client: DesignClient; projectKey: string; admin: boolean; refresh: string }) {
  const text = useAccountText();
  const { t } = useWorkbenchLanguage();
  const version = useEditorSignal(client, state => state?.project?.git);
  const view = useAccountResource(version ? externalIntegrationApi.status(projectKey) : undefined, projectStatusSchema, version + refresh);
  if (!view?.data) return null;
  const { sync, lastCommitOid, errorCode, pending } = view.data;
  const conflict = errorCode === "git_non_fast_forward_conflict";
  const label = [conflict ? t("gitAutoConflict") : text(statusLabels[sync]), lastCommitOid?.slice(0, 8), pending ? `${text("gitQueued")} ${pending}` : null,
    errorCode ? accountError(new ExternalAuthError(errorCode), text) : null].filter(Boolean).join(" · ");
  const icon = <Icon name="gitBranch" size={15} />;
  const status = { className: "header-git-status", "data-tooltip": label };
  return admin
    ? <ButtonLink {...status} iconOnly aria-label={conflict ? text("gitPull") : label} href={accountHref("projects", projectKey)}>{icon}</ButtonLink>
    : conflict ? <GitConflictReason className="header-git-status">{icon}</GitConflictReason>
      : <span {...status} role="status" aria-label={label}>{icon}</span>;
}

export function BindingSyncStatus({ status, subdir }: { status: GitSyncStatus; subdir: string }) {
  const text = useAccountText();
  const { t } = useWorkbenchLanguage();
  return <small role="status" className="project-sync-summary">
    {status.errorCode === "git_non_fast_forward_conflict" ? t("gitAutoConflict") : text(statusLabels[status.sync])}{subdir && ` · ${subdir}`}
    {status.pending > 0 && ` · ${text("gitQueued")} ${status.pending}`}
    {status.lastCommitOid && <code>{status.lastCommitOid}</code>}
    {status.errorCode && <span>{accountError(new ExternalAuthError(status.errorCode), text)}</span>}
  </small>;
}

export function BindingSyncActions({ binding, version, path, csrf, refresh }: {
  binding: NonNullable<GitBindingView["binding"]>; version: number; path: string; csrf: string; refresh: () => void;
}) {
  const [confirmation, setConfirmation] = useState<{ action: "pull" | "publish"; revision: string }>();
  const action = useAccountAction();
  const text = useAccountText();
  const conflict = binding.errorCode === "git_non_fast_forward_conflict";
  const canPublish = binding.sync === "waiting" || !binding.lastCommitOid &&
    (binding.initialCreate || binding.errorCode === "git_baseline_conflict");
  const newBranch = binding.expectedRemoteOid === absentGitBranch;
  if (binding.pending > 0 && binding.sync !== "blocked") return null;

  async function confirm(action: "pull" | "publish") {
    const { contentRevision } = await accountRequest(path + "/revision", currentRevisionSchema);
    setConfirmation({ action, revision: contentRevision });
  }

  async function submit(pathSuffix: string, body: object) {
    await accountRequest(path + "/" + pathSuffix, gitBindingViewSchema, {
      method: "POST", csrf, headers: versionHeaders(version), body,
    });
    refresh();
  }

  const publishLabel = newBranch ? "gitPublishFirstBranch" : "gitPublish";
  return <div className="project-sync-actions">
    {binding.sync === "blocked" && binding.pending > 0 &&
      <Button variant="ghost" disabled={action.busy} onClick={() => void action.run(() => submit("retry", {}))}>{text("integrationRetry")}</Button>}
    {!newBranch && (binding.pending === 0 && binding.sync !== "blocked" || conflict) &&
      <UiButton variant="ghost" size="sm" disabled={action.busy} data-tooltip={conflict ? text("gitRemoteMoved") : undefined}
        onClick={() => void action.run(() => confirm("pull"))}>{text("gitPull")}</UiButton>}
    {canPublish &&
      <Button variant="ghost" disabled={action.busy} onClick={() => void action.run(() => confirm("publish"))}>{text(publishLabel)}</Button>}
    <AccountError failure={action.failure} />
    {confirmation && <AccountDialog title={text(confirmation.action === "pull" ? "gitPull" : publishLabel)}
      actionLabel={text(confirmation.action === "pull" ? "gitPull" : publishLabel)} onClose={() => setConfirmation(undefined)}
      onSubmit={async () => {
        await submit(confirmation.action, { expectedRevision: confirmation.revision });
        setConfirmation(undefined);
      }}>
      <p>{text(confirmation.action === "pull" ? "gitPullHelp" : newBranch ? "gitPublishFirstBranchHelp" : "gitPublishHelp")}</p>
    </AccountDialog>}
  </div>;
}
