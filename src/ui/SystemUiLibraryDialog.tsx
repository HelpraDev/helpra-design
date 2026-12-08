import { GitAutoSyncStatus } from './GitAutoSyncStatus.js';
import { useEffect, useState } from "react";
import { uiLibraryViewSchema } from "../contracts/external-integrations.js";
import { uiLibraryPath } from "../contracts/system-ui-library.js";
import { type DesignClient, errorMessage } from "./api.js";
import { Button, Dialog, DialogDismissButton, Notice } from "./primitives.js";
import { useGitCreationError } from './GitCreationFields.js';
import { SystemUiLibraryFields, useSystemUiLibrary } from "./SystemUiLibraryFields.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

const saveView = uiLibraryViewSchema.extend({ initialized: uiLibraryViewSchema.shape.distAvailable, initialCommitOid: uiLibraryViewSchema.shape.sourceId });

export function SystemUiLibraryDialog({ client, systemId, onClose }: {
  client: DesignClient; systemId: string; onClose(): void;
}) {
  const { t } = useWorkbenchLanguage();
  const [error, setError] = useState("");
  const [view, setView] = useState<(typeof uiLibraryViewSchema)["_output"]>();
  const endpoint = uiLibraryPath(systemId);
  useEffect(() => {
    const controller = new AbortController();
    void client.requestJson(endpoint, { method: "GET", signal: controller.signal }, uiLibraryViewSchema).then(value => {
      if (!controller.signal.aborted) setView(value);
    }, reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); });
    return () => controller.abort();
  }, [client, endpoint]);
  return view ? <LibrarySettings key={systemId} client={client} systemId={systemId} view={view} onClose={onClose} />
    : <Dialog className="git-creation-dialog" title={t("uiLibrary")} onClose={onClose}>
      {error && <Notice error>{error}</Notice>}
    </Dialog>;
}

function LibrarySettings({ client, systemId, view, onClose }: {
  client: DesignClient; systemId: string; view: (typeof uiLibraryViewSchema)["_output"]; onClose(): void;
}) {
  const { t } = useWorkbenchLanguage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const libraryError = useGitCreationError();
  const endpoint = uiLibraryPath(systemId);
  const library = useSystemUiLibrary(client, undefined, Boolean(view.systemSource), view);
  return <Dialog className="git-creation-dialog" title={t("uiLibrary")} onClose={onClose} closeDisabled={busy}>
    <form className="dialog-body git-creation-form git-system-library-form" onSubmit={event => {
      event.preventDefault();
      if (!library.payload || busy) return;
      setBusy(true);
      setError("");
      void client.requestJson(endpoint, { method: "PUT", body: { expectedVersion: view.version, uiLibrary: library.payload } },
        saveView).then(onClose, reason => setError(libraryError(reason))).finally(() => setBusy(false));
    }}>
      <div className="git-system-library-scroll">
      {view.syncStatus && <GitAutoSyncStatus target={view.mode === "git_ui_package" ? "ui" : "system"} targetId={systemId} client={client} path={endpoint} library />}
      {<SystemUiLibraryFields library={library} client={client} busy={busy} />}
      {error && <Notice error>{error}</Notice>}
      </div>
      <footer>
        <DialogDismissButton disabled={busy}>{t("cancel")}</DialogDismissButton>
        <Button type="submit" variant="primary" disabled={busy || !library.payload || !library.edited}>{t("save")}</Button>
      </footer>
    </form>
  </Dialog>;
}
