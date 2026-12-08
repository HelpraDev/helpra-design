import { browserUuid } from '../shared/browser-uuid.js';
import { Input } from "@helpra/ui/primitives";
import { MotionTabPanel, MotionTabs } from "./MotionSelection.js";
import { localized } from "./localizedCopy.js";
import { projectNameKey } from "../contracts/managed-project.js";
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { DesignClient, errorMessage } from "./api.js";
import { missingDesignSystemDetails, type MissingDesignSystemInfo } from "./ApiError.js";
import type { ProjectAction } from "./entry.types.js";
import {
  designSystemsListSchema,
  projectSchema,
  type DesignSystemCatalogItem,
  type OpenProject,
  type WorkingCopy,
} from "./homeModels.js";
import { Button, Dialog, DialogDismissButton, Notice } from "./primitives.js";
import { CreationField } from "./CreationField.js";
import { CreationDescription } from "./CreationDescription.js";
import { CustomSelect } from "./CustomSelect.js";
import { FolderPathField } from "./FolderPathField.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { gitImportPath } from "../contracts/external-integrations.js";
import { GitCreationFields, GitCreationMode, useGitCreationError, type CreationMode } from "./GitCreationFields.js";
import { useGitCreationSource } from "./useGitCreationSource.js";

export function ProjectDialog({
  action,
  client,
  designSystems,
  copies = [],
  allowGit = false,
  onOpen,
  onMissingDesignSystem,
  onClose,
}: {
  action: ProjectAction;
  client: DesignClient;
  designSystems?: DesignSystemCatalogItem[];
  copies?: WorkingCopy[];
  allowGit?: boolean;
  onOpen: (project: OpenProject) => void;
  onMissingDesignSystem?: (info: MissingDesignSystemInfo, rootPath: string) => void;
  onClose: () => void;
}) {
  const { t, language } = useWorkbenchLanguage();
  const [mode, setMode] = useState<"create" | "open">(action === "open" ? "open" : "create");
  const [creationMode, setCreationMode] = useState<CreationMode>("new");
  const tabChanged = useRef(false);
  const [manualName, setName] = useState<string>();
  const nameId = useId();
  const [description, setDescription] = useState("");
  const [creationId] = useState(() => `create-${browserUuid()}`);
  const [path, setPath] = useState("");
  const [repository, setRepository] = useState("");
  const [branch, setBranch] = useState("");
  const [designSubdir, setDesignSubdir] = useState("");
  const [designSystemId, setDesignSystemId] = useState("");
  const [systems, setSystems] = useState<DesignSystemCatalogItem[]>(designSystems ?? []);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const mounted = useRef(false);
  const [error, setError] = useState("");
  const [missingDs, setMissingDs] = useState<MissingDesignSystemInfo | null>(null);
  const cloneSources = copies.filter(copy => copy.capabilities?.operations.includes("design_clone_project"));
  const [cloneSource, setCloneSource] = useState(cloneSources[0]?.workingCopyId ?? "");

  const effectiveAction: ProjectAction = action === "clone" ? "clone" : mode;
  const external = client.identity?.mode === "external";
  const showGit = effectiveAction === "create" && (allowGit || client.identity?.mode === "local");
  const fromGit = showGit && creationMode === "git";
  const git = useGitCreationSource(client, "project", fromGit);
  const name = manualName ?? git.suggestedName;
  const gitError = useGitCreationError();
  const managedClone = external && effectiveAction === "clone";
  const sourceLabel = language === "ru" ? "Исходный проект" : "Source project";
  const projectsDirectory = client.identity?.projectsDirectory ?? "~/.helpra/design/projects";
  const pathSeparator = projectsDirectory.includes("\\") ? "\\" : "/";

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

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
    if (submitting.current) return;
    const folder = path.trim();
    const projectName = name.trim();
    if (effectiveAction === "create" && !projectName) {
      setError(localized("Укажите название проекта."));
      return;
    }
    if (effectiveAction === "create" && copies.some(copy =>
      copy.name && projectNameKey(copy.name) === projectNameKey(projectName))) {
      setError(localized("Проект с таким названием уже существует."));
      return;
    }
    if (fromGit && !git.source) return;
    if (!fromGit && !managedClone && !folder && (effectiveAction !== "create" || !client.can("design_create_project"))) {
      setError(localized("Укажите путь к папке."));
      return;
    }
    if (!managedClone && effectiveAction === "clone" && !repository.trim()) {
      setError(t("repositoryRequired"));
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError("");
    setMissingDs(null);
    try {
      const project =
        fromGit ? await client.requestJson(gitImportPath, { method: "POST", body: git.importPayload({
          kind: "project", name: projectName, source: git.source, designSystemId: designSystemId || null,
        }) }, projectSchema)
        : managedClone ? await client.operation("design_clone_project", {
          sourceWorkingCopyId: cloneSource, slug: creationId.replace("create-", "copy-"), operationId: creationId,
        }, projectSchema)
        : effectiveAction === "clone"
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
              operationId: creationId, name: projectName, template: "empty",
              ...(description.trim() ? { description: description.trim() } : {}),
              ...(designSystemId ? { designSystemId } : {}),
            }, projectSchema)
            : await client.operation(
              "design_open_project",
              {
                rootPath: folder,
                ...(effectiveAction === "create" ? { create: true, name: projectName } : {}),
                ...(effectiveAction === "create" && description.trim() ? { description: description.trim() } : {}),
                ...(effectiveAction === "create" && designSystemId ? { designSystemId } : {}),
              },
              projectSchema,
            );
      if (mounted.current) {
        onOpen(project);
        onClose();
      }
    } catch (reason) {
      if (mounted.current) {
        setError(fromGit ? gitError(reason) : errorMessage(reason));
        if (!fromGit) setMissingDs(missingDesignSystemDetails(reason));
      }
    } finally {
      submitting.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  const localFolder = <FolderPathField client={client}
    label={effectiveAction === "clone" ? localized("Папка назначения") : effectiveAction === "create" ? t("localDeviceFolder") : localized("Папка проекта")}
    autoFocus={!tabChanged.current && effectiveAction === "open"} required={effectiveAction !== "create"}
    value={path} onChange={setPath} onError={setError} disabled={busy} creationLayout={effectiveAction === "create"}
    hint={effectiveAction === "create" ? t("gitFolderHint") : undefined}
    placeholder={effectiveAction === "create" ? `${projectsDirectory}${pathSeparator}<slug>` : localized("Абсолютный путь к локальной папке")} />;

  const fields = <>
    {effectiveAction === "create" && <>
      <CreationField icon="pencil" label={t("createProjectName")} htmlFor={nameId}>
        <Input id={nameId} containerClassName="design-inline-field" required readOnly={busy}
          maxLength={120} value={name} onChange={event => setName(event.target.value)} />
      </CreationField>
      {client.can("design_list_design_systems") && <CreationField icon="component" label={t("designSystem")}>
        <CustomSelect appearance="inline" value={designSystemId} aria-label={t("designSystem")}
          onChange={setDesignSystemId} disabled={busy}
          options={[
            { value: "", label: t("creationNoSystem") },
            ...systems.map(item => ({
              value: item.systemId,
              label: `${item.name} (${item.systemId})${item.available ? "" : ` — ${t("systemUnavailable")}`}`,
              disabled: !item.available,
            })),
          ]} />
      </CreationField>}
      {showGit && <GitCreationMode mode={creationMode} disabled={busy}
        onChange={value => { setCreationMode(value); setError(""); setMissingDs(null); }} />}
      <MotionTabPanel panel={fromGit ? "git" : "local"} className="creation-source-panel">
        {fromGit ? <GitCreationFields client={client} git={git} kind="project" busy={busy} />
          : <><CreationDescription value={description} onChange={setDescription} disabled={busy} />{!external && localFolder}</>}
      </MotionTabPanel>
    </>}
    {!external && effectiveAction !== "create" && <p className="muted">
      {effectiveAction === "clone" ? localized("Укажите репозиторий и новую локальную папку.")
        : localized("Укажите локальную папку, в которой находится design.manifest.json.")}
    </p>}
    {managedClone && <label>
      {sourceLabel}
      <CustomSelect aria-label={sourceLabel} value={cloneSource} onChange={setCloneSource}
        options={cloneSources.map(copy => ({ value: copy.workingCopyId, label: copy.name ?? copy.projectId }))} />
    </label>}
    {effectiveAction === "clone" && !managedClone && (
      <label>
        {localized("Репозиторий")}<Input containerClassName="design-inline-field"
          autoFocus
          required
          value={repository}
          onChange={(event) => setRepository(event.target.value)}
          placeholder={localized("https://… или SSH URL")}
        />
      </label>
    )}
    {!external && effectiveAction !== "create" && localFolder}
    {effectiveAction === "clone" && !managedClone && (
      <>
        <label>
          {localized("Ветка · необязательно")}<Input containerClassName="design-inline-field" value={branch} onChange={(event) => setBranch(event.target.value)} />
        </label>
        <label>
          {localized("Подпапка дизайна · необязательно")}<Input containerClassName="design-inline-field"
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
  </>;

  return (
    <Dialog
      className={effectiveAction === "create" ? "project-dialog git-creation-dialog" : "project-dialog"}
      title={action === "clone" ? localized("Клонировать проект") : t(action === "open" ? "registerExistingProject" : "newProject")}
      focusHeading={action !== "open" && effectiveAction === "create"}
      closeDisabled={busy}
      onClose={() => { if (!submitting.current) onClose(); }}
    >
      <form className={`dialog-body${effectiveAction === "create" ? " git-creation-form" : ""}`} aria-busy={busy} noValidate onSubmit={(event) => void submit(event)}>
        {!external && action === "open" ? (
          <MotionTabs className="dialog-mode-tabs" label={t("newProject")} activeTabId={mode}
            panel={fields} panelClassName="project-mode-fields"
            items={[{ id: "create", label: t("createNewTab"), disabled: busy },
              { id: "open", label: t("existingFolderTab"), disabled: busy }]}
            onTabChange={id => {
              if (id !== "create" && id !== "open") return;
              tabChanged.current ||= id !== mode;
              setMode(id);
              setError("");
            }} />
        ) : <MotionTabPanel panel={effectiveAction} className="project-mode-fields">{fields}</MotionTabPanel>}
        <footer>
          <DialogDismissButton disabled={busy}>{t("cancel")}</DialogDismissButton>
          <Button type="submit" variant="primary" disabled={busy || managedClone && !cloneSource ||
            effectiveAction === "create" && !name.trim() || fromGit && !git.source}>
            {busy && fromGit
              ? t("gitImporting")
              : busy
              ? localized("Открытие…")
              : fromGit ? t("gitImportAction") : effectiveAction === "create"
                ? localized("Создать проект")
                : managedClone ? t("clone") : t("open")}
          </Button>
        </footer>
      </form>
    </Dialog>
  );
}
