import { localized } from "./localizedCopy.js";
import { useEffect, useState, type FormEvent } from "react";
import { DesignClient, errorMessage } from "./api.js";
import { missingDesignSystemDetails, type MissingDesignSystemInfo } from "./ApiError.js";
import type { ProjectAction } from "./entry.types.js";
import {
  designSystemsListSchema,
  projectSchema,
  type DesignSystemCatalogItem,
  type OpenProject,
} from "./models.js";
import { Button, Dialog, Notice } from "./primitives.js";
import { CustomSelect } from "./CustomSelect.js";
import { FolderPathField } from "./FolderPathField.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

export function ProjectDialog({
  action,
  client,
  designSystems,
  onOpen,
  onMissingDesignSystem,
  onClose,
}: {
  action: ProjectAction;
  client: DesignClient;
  designSystems?: DesignSystemCatalogItem[];
  onOpen: (project: OpenProject) => void;
  onMissingDesignSystem?: (info: MissingDesignSystemInfo, rootPath: string) => void;
  onClose: () => void;
}) {
  const { t } = useWorkbenchLanguage();
  const [mode, setMode] = useState<"create" | "open">(action === "open" ? "open" : "create");
  const [name, setName] = useState("");
  const [creationId] = useState(() => `create-${crypto.randomUUID()}`);
  const [path, setPath] = useState("");
  const [repository, setRepository] = useState("");
  const [branch, setBranch] = useState("");
  const [designSubdir, setDesignSubdir] = useState("");
  const [designSystemId, setDesignSystemId] = useState("");
  const [systems, setSystems] = useState<DesignSystemCatalogItem[]>(designSystems ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [missingDs, setMissingDs] = useState<MissingDesignSystemInfo | null>(null);

  const effectiveAction: ProjectAction = action === "clone" ? "clone" : mode;
  const projectsDirectory = client.identity?.projectsDirectory ?? "~/.helpra/design/projects";
  const pathSeparator = projectsDirectory.includes("\\") ? "\\" : "/";

  useEffect(() => {
    if (designSystems) {
      setSystems(designSystems);
      return;
    }
    if (effectiveAction !== "create" || !client.can("design_list_design_systems")) return;
    const controller = new AbortController();
    void client
      .operation("design_list_design_systems", {}, designSystemsListSchema, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setSystems(result.systems);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [effectiveAction, client, designSystems]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const folder = path.trim();
    if (!folder && (effectiveAction !== "create" || !client.can("design_create_project"))) {
      setError(localized("Укажите путь к папке."));
      return;
    }
    if (effectiveAction === "clone" && !repository.trim()) {
      setError(t("repositoryRequired"));
      return;
    }
    setBusy(true);
    setError("");
    setMissingDs(null);
    try {
      const project =
        effectiveAction === "clone"
          ? await client.operation(
              "design_clone_project",
              {
                repository: repository.trim(),
                destination: folder,
                ...(branch ? { branch } : {}),
                ...(designSubdir ? { designSubdir } : {}),
              },
              projectSchema,
            )
          : effectiveAction === "create" && !folder
            ? await client.operation("design_create_project", {
              operationId: creationId, name: name.trim() || "Untitled design", template: "empty",
              ...(designSystemId ? { designSystemId } : {}),
            }, projectSchema)
            : await client.operation(
              "design_open_project",
              {
                rootPath: folder,
                ...(effectiveAction === "create" ? { create: true, name } : {}),
                ...(effectiveAction === "create" && designSystemId ? { designSystemId } : {}),
              },
              projectSchema,
            );
      onOpen(project);
      onClose();
    } catch (reason) {
      setError(errorMessage(reason));
      setMissingDs(missingDesignSystemDetails(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={action === "clone" ? localized("Клонировать проект") : t("newProject")}
      onClose={onClose}
    >
      <form className="dialog-body" noValidate onSubmit={(event) => void submit(event)}>
        {action !== "clone" && (
          <div className="segmented dialog-mode-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "create"}
              className={mode === "create" ? "active" : ""}
              onClick={() => { setMode("create"); setError(""); }}
            >
              {t("createNewTab")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "open"}
              className={mode === "open" ? "active" : ""}
              onClick={() => { setMode("open"); setError(""); }}
            >
              {t("existingFolderTab")}
            </button>
          </div>
        )}
        <p className="muted">
          {effectiveAction === "create"
            ? localized("В новой папке появятся структура холстов и подключённая дизайн-система.")
            : effectiveAction === "clone"
              ? localized("Укажите репозиторий и новую локальную папку.")
              : localized("Укажите локальную папку, в которой находится design.manifest.json.")}
        </p>
        {effectiveAction === "clone" && (
          <label>
            {localized("Репозиторий")}<input
              autoFocus
              required
              value={repository}
              onChange={(event) => setRepository(event.target.value)}
              placeholder={localized("https://… или SSH URL")}
            />
          </label>
        )}
        {effectiveAction === "create" && (
          <label>
            {t("projectNameLabel")}
            <input autoFocus maxLength={120} value={name} onChange={(event) => setName(event.target.value)} />
          </label>
        )}
        <FolderPathField client={client}
          label={effectiveAction === "clone" ? localized("Папка назначения") : effectiveAction === "create" ? t("optionalProjectFolder") : localized("Папка проекта")}
          autoFocus={effectiveAction === "open"} required={effectiveAction !== "create"}
          value={path} onChange={setPath} onError={setError} disabled={busy}
          placeholder={effectiveAction === "create" ? `${projectsDirectory}${pathSeparator}<slug>` : localized("Абсолютный путь к локальной папке")} />
        {effectiveAction === "create" && client.can("design_list_design_systems") && (
          <label>
            {t("designSystem")}
            <CustomSelect
              value={designSystemId}
              aria-label={t("designSystem")}
              onChange={setDesignSystemId}
              options={[
                { value: "", label: t("localDs") },
                ...systems.map((item) => ({
                  value: item.systemId,
                  label: `${item.name} (${item.systemId})${item.available ? "" : ` — ${t("systemUnavailable")}`}`,
                  disabled: !item.available,
                })),
              ]}
            />
          </label>
        )}
        {effectiveAction === "clone" && (
          <>
            <label>
              {localized("Ветка · необязательно")}<input value={branch} onChange={(event) => setBranch(event.target.value)} />
            </label>
            <label>
              {localized("Подпапка дизайна · необязательно")}<input
                value={designSubdir}
                onChange={(event) => setDesignSubdir(event.target.value)}
                placeholder="design"
              />
            </label>
          </>
        )}
        {error && (
          <Notice error>
            <div className="missing-ds-banner">
              <span>{error}</span>
              {missingDs && onMissingDesignSystem && (
                <Button
                  variant="primary"
                  onClick={() => {
                    onMissingDesignSystem(missingDs, path);
                    onClose();
                  }}
                >
                  {localized("Подключить папку") + " "}{missingDs.systemId}
                </Button>
              )}
            </div>
          </Notice>
        )}
        <footer>
          <Button onClick={onClose}>{t("cancel")}</Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy
              ? localized("Открытие…")
              : effectiveAction === "create"
                ? localized("Создать проект")
                : t("open")}
          </Button>
        </footer>
      </form>
    </Dialog>
  );
}
