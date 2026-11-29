import { localized } from "./localizedCopy.js";
import { useState, type FormEvent } from "react";
import { DesignClient, errorMessage } from "./api.js";
import {
  designSystemCatalogItemSchema,
  jsonSchema,
  type DesignSystemCatalogItem,
} from "./models.js";
import { Badge, Button, Dialog, Icon, Notice } from "./primitives.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { publicSandbox } from "./publicSandbox.js";
import { FolderPathField } from "./FolderPathField.js";

export interface DesignSystemDialogRequest {
  mode: "register" | "clone";
  systemId?: string;
  repo?: string;
}

export function DesignSystemDialog({
  client,
  request,
  onSaved,
  onClose,
}: {
  client: DesignClient;
  request: DesignSystemDialogRequest;
  onSaved: (item: DesignSystemCatalogItem) => void;
  onClose: () => void;
}) {
  const [rootPath, setRootPath] = useState("");
  const [repository, setRepository] = useState(request.repo ?? "");
  const [branch, setBranch] = useState("");
  const [designSubdir, setDesignSubdir] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const item =
        request.mode === "clone"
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
      onSaved(item);
      onClose();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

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
            {localized("Репозиторий")}<input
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
            {localized("Ветка · необязательно")}<input
              value={branch}
              onChange={(event) => setBranch(event.target.value)}
            />
          </label>
        )}
        {request.mode === "clone" && (
          <label>
            {localized("Подпапка ДС · необязательно")}<input
              value={designSubdir}
              onChange={(event) => setDesignSubdir(event.target.value)}
              placeholder="design-system"
            />
          </label>
        )}
        <label>
          {localized("Название · необязательно")}<input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={localized("По умолчанию из system.json")}
          />
        </label>
        {error && <Notice error>{error}</Notice>}
        <footer>
          <Button onClick={onClose}>{localized("Отмена")}</Button>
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
  error,
  hideToolbar = false,
  onOpenSystem,
  onRequestDialog,
  onRefresh,
}: {
  client: DesignClient;
  systems: DesignSystemCatalogItem[];
  error: string;
  hideToolbar?: boolean;
  onOpenSystem: (system: DesignSystemCatalogItem) => void;
  onRequestDialog: (request: DesignSystemDialogRequest) => void;
  onRefresh: () => Promise<void>;
}) {
  const { t } = useWorkbenchLanguage();
  const [removingId, setRemovingId] = useState("");
  const [actionError, setActionError] = useState("");

  async function remove(systemId: string) {
    setRemovingId(systemId);
    setActionError("");
    try {
      await client.operation("design_remove_design_system", { systemId }, jsonSchema);
      await onRefresh();
    } catch (reason) {
      setActionError(errorMessage(reason));
    } finally {
      setRemovingId("");
    }
  }

  return (
    <>
      {!hideToolbar && (
        <div className="project-actions">
          {client.can("design_register_design_system") && (
            <Button
              icon="plus"
              variant="primary"
              onClick={() => onRequestDialog({ mode: "register" })}
            >
              {t("addSystem")}
            </Button>
          )}
          {client.can("design_clone_design_system") && (
            <Button
              icon="gitBranch"
              onClick={() => onRequestDialog({ mode: "clone" })}
            >
              {t("clone")}
            </Button>
          )}
        </div>
      )}
      {(error || actionError) && <Notice error>{error || actionError}</Notice>}
      <div className="ds-catalog-list">
        {systems.map((item) => {
          const shortCommit = item.gitCommit?.slice(0, 7);
          const gitLabel = [item.branch, shortCommit].filter(Boolean).join(" · ");
          const count = item.connectedProjects.length;
          return (
            <div key={item.systemId} className="ds-catalog-row">
              <button
                type="button"
                className="ds-catalog-main"
                disabled={!item.available}
                onClick={() => onOpenSystem(item)}
              >
                <span className="project-icon-box" aria-hidden="true">
                  <Icon name="component" size={22} />
                </span>
                <span className="ds-catalog-meta">
                  <span className="ds-catalog-title">
                    <strong>{item.name}</strong>
                    {!publicSandbox && (
                      <Badge tone={item.available ? "neutral" : "warning"}>{item.systemId}</Badge>
                    )}
                    {!item.available && (
                      <Badge tone="warning">{t("systemUnavailable")}</Badge>
                    )}
                  </span>
                  <small className="ds-catalog-stats">
                    {count === 0
                      ? t("connectedProjectsZero")
                      : `${t("connectedProjectsCount")} ${count}`}
                  </small>
                  {!publicSandbox && (
                    <small>
                      {item.remote ?? item.rootPath}
                      {gitLabel ? ` · ${gitLabel}` : ""}
                    </small>
                  )}
                  {!item.available && item.error && (
                    <small className="ds-catalog-error">{item.error}</small>
                  )}
                </span>
                <Icon name="arrow" size={15} />
              </button>
              {client.can("design_remove_design_system") && (
                <Button
                  variant="ghost"
                  icon="close"
                  className="project-row-tool"
                  aria-label={`${t("removeFromCatalog")}: ${item.name}`}
                  data-tooltip={t("removeFromCatalog")}
                  disabled={removingId === item.systemId}
                  onClick={() => void remove(item.systemId)}
                />
              )}
            </div>
          );
        })}
        {!systems.length && (
          <div className="home-empty-list">
            <p className="muted">{t("noSystemsYet")}</p>
          </div>
        )}
      </div>
    </>
  );
}
