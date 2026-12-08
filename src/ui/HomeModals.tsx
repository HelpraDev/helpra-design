import { browserUuid } from '../shared/browser-uuid.js';
import { Input, Textarea } from "@helpra/ui/primitives";
import { z } from "zod";
import { useState, type FormEvent } from "react";
import { DesignClient, errorMessage } from "./api.js";
import {
  summaryContextSchema,
  jsonSchema,
  type DesignSystemCatalogItem,
  type ProjectCanvasSummary,
  type WorkingCopy,
} from "./homeModels.js";
import { Button, Dialog, DialogDismissButton, Notice } from "./primitives.js";
import { CustomSelect } from "./CustomSelect.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

export function EditProjectDialog({
  client,
  copy,
  onSaved,
  onClose,
}: {
  client: DesignClient;
  copy: WorkingCopy;
  onSaved: (metadata: { name: string; description: string | null }) => void;
  onClose: () => void;
}) {
  const { t } = useWorkbenchLanguage();
  const [name, setName] = useState(copy.name ?? copy.projectId);
  const [description, setDescription] = useState(copy.description ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) return;
    setBusy(true);
    setError("");
    try {
      const metadata = await client.operation(
        "design_edit_project_metadata",
        {
          workingCopyId: copy.workingCopyId,
          expectedMetadata: { name: copy.name ?? copy.projectId, description: copy.description ?? null },
          name: trimmedName,
          description: description.trim() || null,
        },
        z.object({ name: z.string(), description: z.string().nullable() }),
        AbortSignal.timeout(10000),
      );
      onSaved(metadata);
      onClose();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title={t("editProject")} onClose={onClose} closeDisabled={busy}>
      <form className="dialog-body" onSubmit={(event) => void submit(event)}>
        <label>
          {t("projectNameLabel")}
          <Input containerClassName="design-inline-field"
            autoFocus
            required
            maxLength={120}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <label>
          {t("projectDescLabel")}
          <Textarea containerClassName="design-inline-field"
            maxLength={1000}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder={t("projectDescPlaceholder")}
          />
        </label>
        {error && <Notice error>{error}</Notice>}
        <footer>
          <DialogDismissButton disabled={busy}>
            {t("cancel")}
          </DialogDismissButton>
          <Button type="submit" variant="primary" disabled={busy || !name.trim()}>
            {t("save")}
          </Button>
        </footer>
      </form>
    </Dialog>
  );
}

export function RemoveProjectDialog({
  client,
  copy,
  onRemoved,
  onClose,
}: {
  client: DesignClient;
  copy: WorkingCopy;
  onRemoved: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useWorkbenchLanguage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function confirm() {
    setBusy(true);
    setError("");
    try {
      const target = { workingCopyId: copy.workingCopyId };
      if (client.identity?.mode === "external") {
        const context = await client.operation("design_get_context", { ...target, detail: "summary" }, summaryContextSchema);
        await client.operation("design_archive_project", { ...target, expectedRevision: context.contentRevision }, jsonSchema);
      } else await client.operation("design_remove_project", target, jsonSchema);
      await onRemoved();
      onClose();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  const external = client.identity?.mode === "external";
  const removeLabel = t(external ? "archiveProject" : "removeFromCatalog");
  return (
    <Dialog title={external ? removeLabel : t("removeProjectTitle")} onClose={onClose} closeDisabled={busy}>
      <div className="dialog-body">
        <p>
          <strong>{copy.name ?? copy.projectId}</strong>
        </p>
        <p className="muted">{t(external ? "archiveProjectNote" : "removeProjectNote")}</p>
        {error && <Notice error>{error}</Notice>}
        <footer>
          <DialogDismissButton disabled={busy}>
            {t("cancel")}
          </DialogDismissButton>
          <Button variant="danger" disabled={busy} onClick={() => void confirm()}>
            {removeLabel}
          </Button>
        </footer>
      </div>
    </Dialog>
  );
}

export function ChangeProjectDsDialog({
  client,
  copy,
  designSystems,
  onSaved,
  onClose,
}: {
  client: DesignClient;
  copy: WorkingCopy;
  designSystems: DesignSystemCatalogItem[];
  onSaved: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useWorkbenchLanguage();
  const [selected, setSelected] = useState(copy.designSystemRef?.systemId ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const ctx = await client.operation(
        "design_get_context",
        { workingCopyId: copy.workingCopyId, detail: "summary" },
        summaryContextSchema,
      );
      await client.operation(
        "design_set_project_design_system",
        {
          workingCopyId: copy.workingCopyId,
          expectedRevision: ctx.contentRevision,
          designSystemId: selected || null,
        },
        jsonSchema,
      );
      await onSaved();
      onClose();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title={t("changeProjectDsTitle")} onClose={onClose} closeDisabled={busy}>
      <form className="dialog-body" onSubmit={(event) => void submit(event)}>
        <label>
          {t("designSystem")}
          <CustomSelect
            value={selected}
            aria-label={t("designSystem")}
            onChange={setSelected}
            options={[
              { value: "", label: t("localDs") },
              ...designSystems.map((item) => ({
                value: item.systemId,
                label: `${item.name} (${item.systemId})${item.available ? "" : ` — ${t("systemUnavailable")}`}`,
                disabled: !item.available,
              })),
            ]}
          />
        </label>
        {error && <Notice error>{error}</Notice>}
        <footer>
          <DialogDismissButton disabled={busy}>
            {t("cancel")}
          </DialogDismissButton>
          <Button type="submit" variant="primary" disabled={busy}>
            {t("save")}
          </Button>
        </footer>
      </form>
    </Dialog>
  );
}

export function DeleteCanvasDialog({
  client,
  copy,
  canvas,
  onDeleted,
  onClose,
}: {
  client: DesignClient;
  copy: WorkingCopy;
  canvas: ProjectCanvasSummary;
  onDeleted: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useWorkbenchLanguage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function confirm() {
    setBusy(true);
    setError("");
    try {
      const projectClient = copy.capabilities ? client.forProject?.(copy.capabilities) ?? client : client;
      const ctx = await projectClient.operation(
        "design_get_context",
        { workingCopyId: copy.workingCopyId, detail: "summary" },
        summaryContextSchema,
      );
      await projectClient.operation(
        "design_mutate_topology",
        {
          workingCopyId: copy.workingCopyId,
          operationId: `del-canvas-${browserUuid()}`,
          expectedRevision: ctx.contentRevision,
          kind: "delete",
          entity: "canvas",
          id: canvas.id,
        },
        jsonSchema,
      );
      await onDeleted();
      onClose();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title={t("removeCanvasConfirm")} onClose={onClose} closeDisabled={busy}>
      <div className="dialog-body">
        <p>
          <strong>{canvas.name}</strong> ({canvas.pageCount} {t("pagesShort")} ·{" "}
          {canvas.artboardCount} {t("framesShort")})
        </p>
        {error && <Notice error>{error}</Notice>}
        <footer>
          <DialogDismissButton disabled={busy}>
            {t("cancel")}
          </DialogDismissButton>
          <Button variant="danger" disabled={busy} onClick={() => void confirm()}>
            {t("confirm")}
          </Button>
        </footer>
      </div>
    </Dialog>
  );
}
