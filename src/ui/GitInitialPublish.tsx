import { useEffect, useState } from "react";
import { gitInitialSourceUrl, gitInitialStateSchema, type GitSourceKind } from "../contracts/external-integrations.js";
import type { DesignClient } from "./api.js";
import { useGitCreationError } from "./GitCreationFields.js";
import { checkSystemPublication, gitPublicationMessage } from "./git-publication.js";
import { Button, Dialog, DialogDismissButton, Notice } from "./primitives.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

export function GitInitialPublish({ client, kind, id }: { client: DesignClient; kind: GitSourceKind; id: string }) {
  const { t } = useWorkbenchLanguage();
  const message = useGitCreationError();
  const path = gitInitialSourceUrl(kind, id);
  const [pending, setPending] = useState<string>();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [checked, setChecked] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void client.requestJson(path, { method: "GET", signal: controller.signal }, gitInitialStateSchema.nullable())
      .then(state => { if (state?.sync === "saved") setPending(path); }).catch(() => undefined);
    return () => controller.abort();
  }, [client, path]);
  if (pending !== path) return null;

  async function sync(action: "pull" | "push") {
    setBusy(true);
    setError("");
    setChecked(false);
    try {
      const state = action === "pull" ? await checkSystemPublication(client, id)
        : await client.requestJson(path, { method: "POST", body: { action } }, gitInitialStateSchema);
      if (state.sync === "synced") {
        setConfirm(false);
        setPending(undefined);
      } else setChecked(true);
    } catch (failure) { setError(gitPublicationMessage(failure, t) ?? message(failure)); }
    finally { setBusy(false); }
  }
  return <>
    <Button variant="ghost" icon="gitBranch" aria-label={t("gitPublishSource")} data-tooltip={t("gitPublishSource")}
      onClick={() => { setError(""); setChecked(false); setConfirm(true); }} />
    {confirm && <Dialog title={t("gitPublishSource")} onClose={() => { if (!busy) setConfirm(false); }} closeDisabled={busy}>
      <form className="dialog-body" onSubmit={event => { event.preventDefault(); if (!busy) void sync("push"); }}>
        <p>{t("gitPublishSourceHelp")}</p>
        {kind === "system" && <p className="muted">{t("gitCheckPublicationHelp")}</p>}
        {error && <Notice error>{error}</Notice>}
        {checked && <Notice>{t("gitPublicationNotSent")}</Notice>}
        <footer>
          <DialogDismissButton disabled={busy}>{t("cancel")}</DialogDismissButton>
          {kind === "system" && <Button className="git-publication-check" type="button" disabled={busy}
            onClick={() => void sync("pull")}>{t("gitCheckPublication")}</Button>}
          <Button type="submit" variant="primary" disabled={busy}>{t("gitPublishSource")}</Button>
        </footer>
      </form>
    </Dialog>}
  </>;
}
