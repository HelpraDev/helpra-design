import { useLayoutEffect, useRef, useState } from "react";
import type { SelectControl } from "@helpra/ui/primitives";
import { errorMessage, type DesignClient } from "./api.js";
import { commentTime } from "./commentPresentation.js";
import { CustomSelect } from "./CustomSelect.js";
import { formatProjectStats } from "./HomeProjectDetails.js";
import { contextSchema, jsonSchema, type DesignSystemCatalogItem, type WorkingCopy } from "./models.js";
import { Dialog, Icon, Notice } from "./primitives.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

export function ProjectInfoDialog({ client, copy, title, systems, canChange, onRefresh, onClose }: {
  client: DesignClient;
  copy: WorkingCopy;
  title: string;
  systems: DesignSystemCatalogItem[];
  canChange: boolean;
  onRefresh?: (() => Promise<void>) | undefined;
  onClose: () => void;
}) {
  const { language, t } = useWorkbenchLanguage();
  const [systemId, setSystemId] = useState(copy.designSystemRef?.systemId ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const systemControl = useRef<SelectControl>(null);
  const restoreSystemFocus = useRef(false);
  useLayoutEffect(() => {
    if (pending || !restoreSystemFocus.current) return;
    restoreSystemFocus.current = false;
    const control = systemControl.current;
    const document = control?.ownerDocument;
    if (document?.activeElement === document?.body) control?.focus({ preventScroll: true });
  }, [pending]);
  const canvases = copy.canvases ?? [];
  const boardCount = canvases.reduce((count, canvas) => count + canvas.artboardCount, 0);
  const selected = systems.find(system => system.systemId === systemId);
  const systemLabel = selected ? `${selected.name} (${systemId})` : systemId || t("localDs");
  const dateFormatter = new Intl.DateTimeFormat(language, { dateStyle: "long" });
  function formatDate(value: string) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "—" : dateFormatter.format(date);
  }
  const source = client.identity?.mode === "external" ? t("hostedProject")
    : copy.publication ? t("publishedProjects") : t("localProjectFolder");

  async function changeSystem(value: string) {
    if (value === systemId || pending) return;
    restoreSystemFocus.current = true;
    setPending(true);
    setError("");
    try {
      const workingCopyId = copy.workingCopyId;
      const context = await client.operation("design_get_context", { workingCopyId, detail: "summary" }, contextSchema);
      await client.operation("design_set_project_design_system", {
        workingCopyId, expectedRevision: context.contentRevision, designSystemId: value || null,
      }, jsonSchema);
      setSystemId(value);
      await onRefresh?.();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setPending(false);
    }
  }

  return <Dialog className="project-info-modal" title={<span className="project-info-name"><Icon name="layers" size={24} />{title}</span>}
    onClose={onClose} closeDisabled={pending}>
    <div className="dialog-body">
      <dl className="project-info-properties">
        <dt>{t("designSystem")}</dt>
        <dd>{canChange ? <CustomSelect controlRef={systemControl} value={systemId} aria-label={t("designSystem")} disabled={pending}
          onChange={value => void changeSystem(value)} options={[
            ...(!selected && systemId ? [{ value: systemId, label: systemId, disabled: true }] : []),
            ...systems.map(system => ({ value: system.systemId, label: `${system.name} (${system.systemId})`, disabled: !system.available })),
            { value: "", label: t("localDs") },
          ]} /> : systemLabel}</dd>
        <dt>{t("canvasesAndArtboards")}</dt>
        <dd>{formatProjectStats(language, canvases.length, boardCount)}{Boolean(copy.pendingApprovalCount) &&
          <span className="muted"> ({copy.pendingApprovalCount} {t("pendingApprovalBadge")})</span>}</dd>
        <dt>{t("openedDate")}</dt>
        <dd><time dateTime={copy.lastOpenedAt}>{formatDate(copy.lastOpenedAt)}</time></dd>
        {copy.updatedAt && <>
          <dt>{t("updatedDate")}</dt>
          <dd><time dateTime={copy.updatedAt} data-tooltip={formatDate(copy.updatedAt)}>{commentTime(copy.updatedAt)}</time></dd>
        </>}
        <dt>{t("projectSource")}</dt>
        <dd>{copy.projectFolder && <><span>{copy.projectFolder}</span> · </>}{source}</dd>
      </dl>
      {error && <Notice error>{error}</Notice>}
    </div>
  </Dialog>;
}
