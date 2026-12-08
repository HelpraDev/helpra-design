import { browserUuid } from '../shared/browser-uuid.js';
import { Details, Button as UiButton } from "@helpra/ui/primitives";
import { localized } from "./localizedCopy.js";
import { useState, type FormEvent } from "react";
import { DesignClient, errorMessage } from "./api.js";
import {
  summaryContextSchema,
  projectComponentDirsResultSchema,
  type DesignSystemCatalogItem,
  type ProjectCanvasSummary,
  type WorkingCopy,
} from "./homeModels.js";
import { Badge, Button, Dialog, DialogDismissButton, Icon, Notice } from "./primitives.js";
import { useWorkbenchLanguage, type Language } from "./workbenchI18n.js";
import { FolderPathField } from "./FolderPathField.js";
import { CustomSelect } from "./CustomSelect.js";
import type { ComponentDirectoryEntry, SharedPackageDirectory } from "../contracts/project-component-dirs.js";

export type ComponentDirsResult = import('zod').infer<typeof projectComponentDirsResultSchema>;
const directoryKey = (entry: ComponentDirectoryEntry) => typeof entry === "string" ? entry : entry.sourceId;

const ruPlural = new Intl.PluralRules("ru");

function formatRuCount(n: number, one: string, few: string, many: string): string {
  const form = ruPlural.select(n);
  if (form === "one") return `${n} ${one}`;
  if (form === "few") return `${n} ${few}`;
  return `${n} ${many}`;
}

export function formatCanvasStats(
  language: Language,
  pageCount: number,
  artboardCount: number,
): string {
  if (language === "ru") {
    return `${formatRuCount(pageCount, "страница", "страницы", "страниц")} · ${formatRuCount(artboardCount, "макет", "макета", "макетов")}`;
  }
  const pages = `${pageCount} ${pageCount === 1 ? "page" : "pages"}`;
  const boards = `${artboardCount} ${artboardCount === 1 ? "artboard" : "artboards"}`;
  return `${pages} · ${boards}`;
}

export function formatProjectStats(language: Language, canvasCount: number, artboardCount: number): string {
  if (language === "ru") {
    return `${formatRuCount(canvasCount, "холст", "холста", "холстов")} · ${formatRuCount(artboardCount, "макет", "макета", "макетов")}`;
  }
  return `${canvasCount} ${canvasCount === 1 ? "canvas" : "canvases"} · ${artboardCount} ${artboardCount === 1 ? "artboard" : "artboards"}`;
}

export function AddComponentFolderDialog({
  client,
  copy,
  existingDirs,
  onSaved,
  onClose,
}: {
  client: DesignClient;
  copy: WorkingCopy;
  existingDirs: readonly ComponentDirectoryEntry[];
  onSaved: (result: ComponentDirsResult) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useWorkbenchLanguage();
  const [folder, setFolder] = useState("");
  const [sourceId, setSourceId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const sharedOptions = copy.availableSharedPackages?.filter(source =>
    !existingDirs.some(entry => typeof entry !== "string" && entry.sourceId === source.sourceId)) ?? [];

  async function submit(event: FormEvent) {
    event.preventDefault();
    const normalized = folder.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    if (!sourceId && !normalized) {
      setError(localized("Укажите путь к папке."));
      return;
    }
    if (!sourceId && existingDirs.some(item => typeof item === "string" && item.toLowerCase() === normalized.toLowerCase())) {
      setError(localized("Эта папка уже добавлена."));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const ctx = await client.operation(
        "design_get_context",
        { workingCopyId: copy.workingCopyId, detail: "summary" },
        summaryContextSchema,
      );
      const result = await client.operation(
        "design_manage_project_component_dirs",
        {
          workingCopyId: copy.workingCopyId,
          expectedRevision: ctx.contentRevision,
          operationId: `cdir-add-${browserUuid()}`,
          action: "add",
          ...(sourceId ? { sourceId } : { relativePath: normalized }),
        },
        projectComponentDirsResultSchema,
      );
      await onSaved(result);
      onClose();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title={t("addComponentFolderTitle")} onClose={onClose} closeDisabled={busy}>
      <form className="dialog-body" onSubmit={(event) => void submit(event)}>
        {sharedOptions.length > 0 && <CustomSelect aria-label={t("componentFolderSource")} value={sourceId}
          onChange={setSourceId} disabled={busy} options={[
            { value: "", label: t("localComponentFolder") },
            ...sharedOptions.map(source => ({ value: source.sourceId, label: source.packageName, description: source.sourceId })),
          ]} />}
        {!sourceId && <FolderPathField client={client} label={t("componentFolderPathLabel")} autoFocus required
          workingCopyId={copy.workingCopyId} value={folder} onChange={setFolder} onError={setError} disabled={busy}
          placeholder={t("componentFolderPlaceholder")} />}
        {error && <Notice error>{error}</Notice>}
        <footer>
          <DialogDismissButton disabled={busy}>
            {t("cancel")}
          </DialogDismissButton>
          <Button type="submit" variant="primary" disabled={busy || (!sourceId && !folder.trim())}>
            {t("save")}
          </Button>
        </footer>
      </form>
    </Dialog>
  );
}

export function HomeProjectDetails({
  copy,
  title,
  systemId,
  linkedSystem,
  componentDirs,
  sharedPackageDirs,
  canSetDs,
  canManageDirs,
  canDeleteCanvas,
  dirBusyKey,
  dirError,
  onChangeProjectDs,
  onOpenDesignSystem,
  onAddComponentDir,
  onRemoveComponentDir,
  onOpenCanvas,
  onOpenProject,
  onDeleteCanvas,
}: {
  copy: WorkingCopy;
  title: string;
  systemId: string;
  linkedSystem: DesignSystemCatalogItem | undefined;
  componentDirs: readonly ComponentDirectoryEntry[];
  sharedPackageDirs: readonly SharedPackageDirectory[];
  canSetDs: boolean;
  canManageDirs: boolean;
  canDeleteCanvas: boolean;
  dirBusyKey: string | null;
  dirError: string;
  onChangeProjectDs: (copy: WorkingCopy) => void;
  onOpenDesignSystem: (system: DesignSystemCatalogItem) => void;
  onAddComponentDir: (copy: WorkingCopy) => void;
  onRemoveComponentDir: (copy: WorkingCopy, entry: ComponentDirectoryEntry) => void;
  onOpenCanvas: (copy: WorkingCopy, canvasId: string) => void;
  onOpenProject: (copy: WorkingCopy) => void;
  onDeleteCanvas: (copy: WorkingCopy, canvas: ProjectCanvasSummary) => void;
}) {
  const { language, t } = useWorkbenchLanguage();
  const canvases = copy.canvases ?? [];
  const hasAvailableSystem = Boolean(linkedSystem?.available);
  const dsTitle = linkedSystem ? linkedSystem.name : systemId || t("dsNotConnected");
  const dsSubtitle = !systemId
    ? t("dsConnectHint")
    : !hasAvailableSystem
      ? t("dsUnavailableInCatalog")
      : systemId;
  const systemContent = <>
    <span className="project-linked-system-icon" aria-hidden="true">◈</span>
    <span className="project-linked-system-copy">
      <strong>{dsTitle}</strong>
      <small>{dsSubtitle}</small>
    </span>
  </>;

  return (
    <div className="project-expanded-body">
      <section className="project-section" data-project-section="design-system">
        <h3 className="project-section-title">{t("designSystem")}</h3>
        <div className={`project-linked-system ${hasAvailableSystem ? "has-system" : ""}`} data-linked-system-id={linkedSystem?.systemId}>
          {linkedSystem?.available
            ? <UiButton variant="ghost" size="sm" className="project-linked-system-main" onClick={() => onOpenDesignSystem(linkedSystem)}>
                {systemContent}
              </UiButton>
            : <div className="project-linked-system-main">{systemContent}</div>}
          <div className="project-linked-system-actions">
            {canSetDs && (
              <Button
                variant={systemId ? "ghost" : "primary"}
                className={`home-btn-sm ${systemId ? "home-ds-edit-btn" : ""}`}
                onClick={() => onChangeProjectDs(copy)}
              >
                {systemId ? t("change") : t("connect")}
              </Button>
            )}
          </div>
        </div>
      </section>

      <section className="project-section" data-project-section="components">
        <h3 className="project-section-title">{t("componentsSection")}</h3>
        {componentDirs.length > 0 && (
          <ul className="project-component-list" aria-label={t("componentsSection")}>
            {componentDirs.map(entry => {
              const dirKey = directoryKey(entry);
              const key = `${copy.workingCopyId}:${dirKey}`;
              const shared = typeof entry === "string" ? undefined : sharedPackageDirs.find(dir => dir.sourceId === entry.sourceId);
              const label = shared?.label ?? dirKey;
              return (
                <li key={typeof entry === "string" ? entry : "shared:" + dirKey} className="project-component-row" data-component-dir={dirKey}>
                  <span className="canvas-mini-icon" aria-hidden="true">
                    <Icon name="folder" size={15} />
                  </span>
                  {shared?.available ? (
                    <Details className="project-component-path project-shared-package" summary={<><span>{label}</span> <small>{shared.version} · {shared.sourceId}</small></>}>
                      <ul className="project-shared-exports">
                        {shared.components.map(node => <li key={node.id}>{node.name}</li>)}
                      </ul>
                      {shared.tokens.length > 0 && <Details summary={t("tokens")}><ul>
                        {shared.tokens.map(node => <li key={node.id}>{node.name}</li>)}
                      </ul></Details>}
                    </Details>
                  ) : (
                    <span className="project-component-path">{label}{typeof entry !== "string" && ` · ${t("sharedPackageUnavailable")}`}</span>
                  )}
                  {canManageDirs && (
                    <Button
                      variant="ghost"
                      icon="close"
                      className="project-row-tool project-tool-delete"
                      aria-label={`${t("removeComponentFolder")}: ${label}`}
                      data-tooltip={t("removeComponentFolder")}
                      disabled={dirBusyKey === key}
                      onClick={() => onRemoveComponentDir(copy, entry)}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {canManageDirs && (
          <Button
            variant="primary"
            icon="plus"
            className="project-add-folder-btn"
            data-testid="add-component-folder-btn"
            onClick={() => onAddComponentDir(copy)}
          >
            {t("addComponentFolder")}
          </Button>
        )}
        {dirError && <Notice error>{dirError}</Notice>}
      </section>

      <section className="project-section" data-project-section="canvases">
        <h3 className="project-section-title">{t("canvases")}</h3>
        {canvases.length > 0 ? (
          <ul className="project-canvas-list" aria-label={`${t("canvasesOfProject")} ${title}`}>
            {canvases.map((canvas) => (
              <li
                key={canvas.id}
                className="project-canvas-row"
                data-working-copy-id={copy.workingCopyId}
                data-home-canvas-id={canvas.id}
              >
                <UiButton variant="ghost" size="sm"
                  type="button"
                  className="project-canvas-main"
                  aria-label={`${t("openCanvasAria")} «${canvas.name}»`}
                  onClick={() => onOpenCanvas(copy, canvas.id)}
                >
                  <span className="canvas-mini-icon" aria-hidden="true">
                    <Icon name="panelsTopLeft" size={16} />
                  </span>
                  <span className="project-canvas-meta">
                    <span className="project-canvas-title truncate">{canvas.name}</span>
                    <small className="project-canvas-stats">
                      {formatCanvasStats(language, canvas.pageCount, canvas.artboardCount)}
                    </small>
                  </span>
                  {canvas.pendingApprovalCount > 0 && (
                    <Badge tone="warning">
                      {canvas.pendingApprovalCount} {t("pendingApprovalBadge")}
                    </Badge>
                  )}
                </UiButton>
                {canDeleteCanvas && (
                  <Button
                    variant="ghost"
                    icon="trash"
                    className="project-row-tool project-tool-delete"
                    aria-label={`${t("removeCanvasConfirm")}: ${canvas.name}`}
                    data-tooltip={t("removeCanvasConfirm")}
                    onClick={() => onDeleteCanvas(copy, canvas)}
                  />
                )}
              </li>
            ))}
          </ul>
        ) : (
          <div className="project-empty-canvases">
            <span className="muted">{t("noCanvases")}</span>
            <Button variant="primary" onClick={() => onOpenProject(copy)}>
              {t("open")}
            </Button>
          </div>
        )}
      </section>
    </div>
  );
}
