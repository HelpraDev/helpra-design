import { browserUuid } from '../shared/browser-uuid.js';
import { SystemUiLibraryDialog } from './SystemUiLibraryDialog.js';
import { GitAutoSyncStatus } from './GitAutoSyncStatus.js';
import { Input, Button as UiButton } from "@helpra/ui/primitives";
import { localized } from "./localizedCopy.js";
import { useContextMenuResolver, type ContextMenuItem } from "./ContextMenu.js";
import { z } from "zod";
import { useId, useRef, useState, type FormEvent } from "react";
import { DesignClient, errorMessage } from "./api.js";
import { ApiError } from "./ApiError.js";
import {
  designSystemCatalogItemSchema,
  jsonSchema,
  type DesignSystemCatalogItem,
} from "./homeModels.js";
import { Badge, Button, Dialog, DialogDismissButton, Icon, Notice } from "./primitives.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { publicSandbox } from "./publicSandbox.js";
import { CreationField } from "./CreationField.js";
import { CreationDescription } from "./CreationDescription.js";
import { FolderPathField } from "./FolderPathField.js";
import { systemsPath } from "../contracts/system-ui-library.js";
import { SystemUiLibraryFields, useSystemUiLibrary } from "./SystemUiLibraryFields.js";
import { GitCreationFields, GitCreationMode, useGitCreationError, type CreationMode } from "./GitCreationFields.js";
import { useGitCreationSource } from "./useGitCreationSource.js";
import { MotionTabPanel } from "./MotionSelection.js";
import { checkSystemPublication, gitPublicationMessage, pendingGitPublication } from "./git-publication.js";

export interface DesignSystemDialogRequest {
  mode: "register" | "clone" | "create";
  systemId?: string;
  repo?: string;
}

export function DesignSystemDialog({
  client,
  request,
  allowGit,
  onSaved,
  onClose,
}: {
  client: DesignClient;
  request: DesignSystemDialogRequest;
  allowGit?: boolean;
  onSaved: (item: DesignSystemCatalogItem, fromGit: boolean) => void;
  onClose: () => void;
}) {
  const { t } = useWorkbenchLanguage();
  const [rootPath, setRootPath] = useState("");
  const [repository, setRepository] = useState(request.repo ?? "");
  const [branch, setBranch] = useState("");
  const [designSubdir, setDesignSubdir] = useState("");
  const [manualName, setName] = useState<string>();
  const nameId = useId();
  const [description, setDescription] = useState("");
  const external = client.identity?.mode === "external" && !publicSandbox;
  const [mode, setMode] = useState<CreationMode>(external && allowGit ? "git" : "new");
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const creationAttempt = useRef<{ input: string; requestId: string }>(undefined);
  const [error, setError] = useState("");
  const showGit = request.mode === "create" && (allowGit || client.identity?.mode === "local");
  const fromGit = request.mode === "create" && (showGit && (external || mode === "git"));
  const git = useGitCreationSource(client, "system", fromGit);
  const library = useSystemUiLibrary(client, git, fromGit);
  const name = manualName ?? git.suggestedName;
  const gitError = useGitCreationError();

  function standalonePayload() {
    const input = { name: name.trim(), uiLibrary: library.payload,
      ...(description.trim() ? { description: description.trim() } : {}),
      ...(client.identity?.mode === "local" && rootPath.trim() ? { rootPath: rootPath.trim() } : {}),
    };
    if (input.uiLibrary?.mode !== "git_ui_package") return input;
    const fingerprint = JSON.stringify(input);
    if (creationAttempt.current?.input !== fingerprint) {
      creationAttempt.current = { input: fingerprint, requestId: browserUuid() };
    }
    return { ...input, requestId: creationAttempt.current.requestId };
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (submitting.current || request.mode === "create" && (!name.trim() || !library.valid) || fromGit && (!git.source || library.loading || library.preflightFailed)) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const item =
        fromGit
          ? await client.requestJson(systemsPath, { method: "POST", body: git.importPayload({ name: name.trim(), source: git.source, uiLibrary: library.payload }) },
              designSystemCatalogItemSchema)
          : request.mode === "create"
          ? await client.requestJson(systemsPath, { method: "POST", body: standalonePayload() }, designSystemCatalogItemSchema)
          : request.mode === "clone"
          ? await client.operation(
              "design_clone_design_system",
              {
                repository,
                destination: rootPath,
                ...(branch ? { branch } : {}),
                ...(designSubdir ? { designSubdir } : {}),
                ...(request.systemId ? { systemId: request.systemId } : {}),
                ...(name.trim() ? { name: name.trim() } : {}),
              },
              designSystemCatalogItemSchema,
            )
          : await client.operation(
              "design_register_design_system",
              {
                rootPath,
                ...(request.systemId ? { systemId: request.systemId } : {}),
                ...(name.trim() ? { name: name.trim() } : {}),
                ...(request.repo ? { remote: request.repo } : {}),
              },
              designSystemCatalogItemSchema,
            );
      onSaved(item, fromGit);
      onClose();
    } catch (reason) {
      setError(fromGit ? gitError(reason) : errorMessage(reason));
    } finally {
      setBusy(false);
      submitting.current = false;
    }
  }

  if (request.mode === "create") return (
    <Dialog className="git-creation-dialog" title={t("newSystem")} onClose={onClose} closeDisabled={busy} focusHeading>
      <form className="dialog-body git-creation-form git-system-library-form" onSubmit={event => void submit(event)}>
        <div className="git-system-library-scroll">
        <CreationField icon="pencil" label={t("createSystemName")} htmlFor={nameId}>
          <Input id={nameId} containerClassName="design-inline-field" required readOnly={busy}
            maxLength={200} value={name} onChange={event => setName(event.target.value)} />
        </CreationField>
        {showGit && <GitCreationMode mode={fromGit ? "git" : mode} gitOnly={external} disabled={busy} onChange={value => { setMode(value); setError(""); }} />}
        <MotionTabPanel panel={mode} className="creation-source-panel">
          {fromGit ? <GitCreationFields client={client} git={git} kind="system" busy={busy} /> : <>
            <CreationDescription value={description} onChange={setDescription} disabled={busy} />
            {client.identity?.mode === "local" && <FolderPathField client={client} label={t("localDeviceFolder")}
              value={rootPath} onChange={setRootPath} onError={setError} disabled={busy} creationLayout
              placeholder={t("gitFolderPlaceholder")} hint={t("gitFolderHint")} />}
          </>}
        </MotionTabPanel>
        {!publicSandbox && (!external || allowGit) && <SystemUiLibraryFields client={client} library={library} busy={busy} />}
        {(error || library.preflightFailed) && <Notice error>{error || t("gitInvalidSource")}</Notice>}
        </div>
        <footer>
          <DialogDismissButton disabled={busy}>{t("cancel")}</DialogDismissButton>
          <Button type="submit" variant="primary" disabled={busy || !name.trim() || !library.valid || fromGit && (!git.source || library.loading || library.preflightFailed)}>
            {t(fromGit ? busy ? "gitImporting" : "gitImportAction" : "createSystem")}
          </Button>
        </footer>
      </form>
    </Dialog>
  );

  return (
    <Dialog
      title={
        request.mode === "clone"
          ? localized("Клонировать дизайн-систему")
          : request.systemId
            ? localized("Подключить %1", request.systemId)
            : localized("Добавить папку дизайн-системы")
      }
      onClose={onClose}
    >
      <form className="dialog-body" onSubmit={(event) => void submit(event)}>
        <p className="muted">
          {request.mode === "clone"
            ? localized("Укажите Git-репозиторий дизайн-системы и пустую локальную папку.")
            : request.systemId
              ? localized("Укажите локальную папку дизайн-системы с system.json (id: %1).", request.systemId)
              : localized("Укажите локальную папку, содержащую system.json, токены и документацию дизайн-системы.")}
        </p>
        {request.mode === "clone" && (
          <label>
            {localized("Репозиторий")}<Input containerClassName="design-inline-field"
              autoFocus
              required
              value={repository}
              onChange={(event) => setRepository(event.target.value)}
              placeholder="git@example.org:team/design-system.git"
            />
          </label>
        )}
        <FolderPathField client={client}
          label={request.mode === "clone" ? localized("Папка назначения") : localized("Папка дизайн-системы")}
          autoFocus={request.mode !== "clone"} required
          value={rootPath} onChange={setRootPath} onError={setError} disabled={busy}
          placeholder={localized("Абсолютный путь к локальной папке")} />
        {request.mode === "clone" && (
          <label>
            {localized("Ветка · необязательно")}<Input containerClassName="design-inline-field"
              value={branch}
              onChange={(event) => setBranch(event.target.value)}
            />
          </label>
        )}
        {request.mode === "clone" && (
          <label>
            {localized("Подпапка ДС · необязательно")}<Input containerClassName="design-inline-field"
              value={designSubdir}
              onChange={(event) => setDesignSubdir(event.target.value)}
              placeholder="design-system"
            />
          </label>
        )}
        <label>
          {localized("Название · необязательно")}<Input containerClassName="design-inline-field"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={localized("По умолчанию из system.json")}
          />
        </label>
        {error && <Notice error>{error}</Notice>}
        <footer>
          <DialogDismissButton>{localized("Отмена")}</DialogDismissButton>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy
              ? localized("Подключение…")
              : request.mode === "clone"
                ? localized("Клонировать и подключить")
                : localized("Подключить")}
          </Button>
        </footer>
      </form>
    </Dialog>
  );
}

export function DesignSystemsCatalog({
  client,
  systems,
  allowGit,
  error,
  onOpenSystem,
  onRefresh,
}: {
  client: DesignClient;
  systems: DesignSystemCatalogItem[];
  allowGit?: boolean;
  error: string;
  onOpenSystem: (system: DesignSystemCatalogItem) => void;
  onRefresh: () => Promise<void>;
}) {
  const { t } = useWorkbenchLanguage();
  const [removingId, setRemovingId] = useState("");
  const [actionError, setActionError] = useState<unknown>();
  const [archiving, setArchiving] = useState<DesignSystemCatalogItem | null>(null);
  const [librarySystem, setLibrarySystem] = useState<string>();
  const [renaming, setRenaming] = useState<DesignSystemCatalogItem | null>(null);

  async function remove(systemId: string, archive = false) {
    setRemovingId(systemId);
    setActionError(undefined);
    try {
      if (archive) {
        const { contentRevision } = await client.operation("design_list_ds_docs", { systemId }, z.object({ contentRevision: z.string() }));
        await client.operation("design_archive_design_system", { systemId, expectedRevision: contentRevision }, jsonSchema);
        setArchiving(null);
      } else await client.operation("design_remove_design_system", { systemId }, jsonSchema);
      await onRefresh();
    } catch (reason) {
      setActionError(reason);
    } finally {
      setRemovingId("");
    }
  }

  async function checkPublication(systemId: string) {
    setRemovingId(systemId);
    setActionError(undefined);
    try { await checkSystemPublication(client, systemId); }
    catch (reason) { setActionError(reason); }
    finally { setRemovingId(""); }
  }
  const actionMessage = actionError === undefined ? "" : gitPublicationMessage(actionError, t) ?? errorMessage(actionError);

  useContextMenuResolver(20, (_event, target) => {
    const row = target instanceof Element ? target.closest<HTMLElement>("[data-catalog-system-id]") : null;
    const item = row && systems.find(system => system.systemId === row.dataset.catalogSystemId);
    if (!item) return null;
    const items: ContextMenuItem[] = [{
      id: "open-system", label: t("open"), icon: "book", disabled: !item.available,
      onSelect: () => onOpenSystem(item),
    }];
    if (client.can("design_update_design_system")) items.push({
      id: "rename-system", label: t("renameSystem"), icon: "pencil", onSelect: () => setRenaming(item),
    });
    if (!publicSandbox && item.available && client.can("design_apply_design_system_files")) items.push({
      id: "ui-library", label: t("uiLibrary"), icon: "component", onSelect: () => setLibrarySystem(item.systemId),
    });
    if (client.can("design_remove_design_system")) items.push({
      id: "remove-system", label: t("removeFromCatalog"), icon: "trash", danger: true,
      disabled: removingId === item.systemId, onSelect: () => void remove(item.systemId),
    });
    if (item.canArchive) items.push({
      id: "archive-system", label: t("archiveSystem"), icon: "trash", danger: true,
      onSelect: () => { setActionError(undefined); setArchiving(item); },
    });
    return items;
  });

  return (
    <>
      {(error || (!archiving && actionMessage)) && <Notice error>{error || actionMessage}</Notice>}
      <div className="ds-catalog-list">
        {systems.map((item) => {
          const count = item.connectedProjects.length;
          return (
            <div key={item.systemId} className="ds-catalog-row" data-catalog-system-id={item.systemId}>
              <UiButton variant="ghost" size="sm"
                type="button"
                className="ds-catalog-main"
                disabled={!item.available}
                onClick={() => onOpenSystem(item)}
                data-tooltip={count === 0 ? t("connectedProjectsZero") : `${t("connectedProjectsCount")} ${count}`}
              >
                <span className="project-icon-box" aria-hidden="true">
                  <Icon name="book" size={22} />
                </span>
                <span className="ds-catalog-meta">
                  <span className="ds-catalog-title">
                    <strong>{item.name}</strong>
                    {!publicSandbox && (
                      <span className="ds-catalog-slug truncate">{item.systemId}</span>
                    )}
                    {!item.available && (
                      <Badge tone="warning">{t("systemUnavailable")}</Badge>
                    )}
                  </span>
                  {!item.available && item.error && (
                    <small className="ds-catalog-error">{item.error}</small>
                  )}
                </span>
              </UiButton>
              {!publicSandbox && item.available && ["local", "external"].includes(client.identity?.mode ?? "") &&
                <GitAutoSyncStatus target="system" targetId={item.systemId} client={client} path={systemsPath + "/" + encodeURIComponent(item.systemId) + "/git-sync"} />}
              {client.can("design_update_design_system") && (
                <Button variant="ghost" icon="pencil" className="project-row-tool"
                  aria-label={`${t("renameSystem")}: ${item.name}`}
                  data-tooltip={t("renameSystem")} onClick={() => setRenaming(item)} />
              )}
              {client.can("design_remove_design_system") && (
                <Button
                  variant="ghost"
                  icon="trash"
                  className="project-row-tool project-tool-delete"
                  aria-label={`${t("removeFromCatalog")}: ${item.name}`}
                  data-tooltip={t("removeFromCatalog")}
                  disabled={removingId === item.systemId}
                  onClick={() => void remove(item.systemId)}
                />
              )}
              {item.canArchive && (
                <Button variant="ghost" icon="trash" className="project-row-tool project-tool-delete"
                  aria-label={`${t("archiveSystem")}: ${item.name}`} data-tooltip={t("archiveSystem")}
                  onClick={() => { setActionError(undefined); setArchiving(item); }} />
              )}
            </div>
          );
        })}
        {!error && !systems.length && (
          <div className="home-empty-list">
            <p className="muted">{t(client.identity?.mode !== "external" ? "noSystemsYet"
              : !client.can("design_create_design_system") ? "noVisibleSystemsYet" : allowGit ? "noSystemsYet" : "noManagedSystemsYet")}</p>
          </div>
        )}
      </div>
      {librarySystem && <SystemUiLibraryDialog client={client} systemId={librarySystem} onClose={() => setLibrarySystem(undefined)} />}
      {renaming && <RenameSystemDialog client={client} item={renaming} onSaved={onRefresh} onClose={() => setRenaming(null)} />}
      {archiving && (
        <Dialog title={t("archiveSystem")} onClose={() => setArchiving(null)} closeDisabled={Boolean(removingId)}>
          <div className="dialog-body">
            <p>{archiving.name}</p>
            {actionMessage && <Notice error>{actionMessage}</Notice>}
            <footer>
              <DialogDismissButton disabled={Boolean(removingId)}>{t("cancel")}</DialogDismissButton>
              {pendingGitPublication(actionError) && <Button className="git-publication-check" disabled={Boolean(removingId)}
                onClick={() => void checkPublication(archiving.systemId)}>{t("gitCheckPublication")}</Button>}
              <Button variant="danger" disabled={Boolean(removingId)} onClick={() => void remove(archiving.systemId, true)}>{t("archiveSystem")}</Button>
            </footer>
          </div>
        </Dialog>
      )}
    </>
  );
}

function RenameSystemDialog({ client, item, onSaved, onClose }: {
  client: DesignClient;
  item: DesignSystemCatalogItem;
  onSaved: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useWorkbenchLanguage();
  const [name, setName] = useState(item.name);
  const [currentName, setCurrentName] = useState<string | null>(item.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function refreshName() {
    try {
      const { systems } = await client.operation("design_list_design_systems", {},
        z.object({ systems: z.array(designSystemCatalogItemSchema) }));
      const latest = systems.find(system => system.systemId === item.systemId);
      setCurrentName(latest?.name ?? null);
      setError(t(latest ? "systemRenameConflict" : "systemRenameRefreshFailed"));
    } catch {
      setError(t("systemRenameRefreshFailed"));
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    setError("");
    try {
      if (currentName === null) {
        await refreshName();
        return;
      }
      await client.operation("design_update_design_system", {
        systemId: item.systemId, name: name.trim(), expectedName: currentName,
      }, designSystemCatalogItemSchema);
      await onSaved();
      onClose();
    } catch (reason) {
      if (reason instanceof ApiError && reason.code === "source_conflict") {
        setCurrentName(null);
        await refreshName();
      } else {
        setError(errorMessage(reason));
      }
    } finally {
      setBusy(false);
    }
  }

  return <Dialog title={t("renameSystem")} onClose={onClose} closeDisabled={busy}>
    <form className="dialog-body" onSubmit={event => void submit(event)}>
      <label>{t("systemNameLabel")}<Input containerClassName="design-inline-field" autoFocus required
        maxLength={200} value={name} onChange={event => setName(event.target.value)} /></label>
      {error && <Notice error>{error}{currentName !== null && currentName !== item.name && <> <strong>{currentName}</strong></>}</Notice>}
      <footer>
        <DialogDismissButton disabled={busy}>{t("cancel")}</DialogDismissButton>
        <Button type="submit" variant="primary" disabled={busy || !name.trim() || name.trim() === currentName}>
          {t(currentName === null ? "retry" : "save")}
        </Button>
      </footer>
    </form>
  </Dialog>;
}
