import { z } from "zod";
import { useState, type FormEvent } from "react";
import { DesignClient, errorMessage } from "./api.js";
import {
  contextSchema,
  jsonSchema,
  type DesignSystemCatalogItem,
  type ProjectCanvasSummary,
  type WorkingCopy,
} from "./models.js";
import { Button, Dialog, Notice } from "./primitives.js";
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
          <input
            autoFocus
            required
            maxLength={120}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <label>
          {t("projectDescLabel")}
          <textarea
            maxLength={1000}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder={t("projectDescPlaceholder")}
          />
        </label>
        {error && <Notice error>{error}</Notice>}
        <footer>
          <Button onClick={onClose} disabled={busy}>
            {t("cancel")}
          </Button>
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
      await client.operation(
        "design_remove_project",
        { workingCopyId: copy.workingCopyId },
        jsonSchema,
      );
      await onRemoved();
      onClose();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title={t("removeProjectTitle")} onClose={onClose} closeDisabled={busy}>
      <div className="dialog-body">
        <p>
          <strong>{copy.name ?? copy.projectId}</strong>
        </p>
        <p className="muted">{t("removeProjectNote")}</p>
        {error && <Notice error>{error}</Notice>}
        <footer>
          <Button onClick={onClose} disabled={busy}>
            {t("cancel")}
          </Button>
          <Button variant="danger" disabled={busy} onClick={() => void confirm()}>
            {t("removeFromCatalog")}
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
        contextSchema,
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
          <Button onClick={onClose} disabled={busy}>
            {t("cancel")}
          </Button>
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
      const ctx = await client.operation(
        "design_get_context",
        { workingCopyId: copy.workingCopyId, detail: "summary" },
        contextSchema,
      );
      await client.operation(
        "design_mutate_topology",
        {
          workingCopyId: copy.workingCopyId,
          operationId: `del-canvas-${crypto.randomUUID()}`,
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
          <Button onClick={onClose} disabled={busy}>
            {t("cancel")}
          </Button>
          <Button variant="danger" disabled={busy} onClick={() => void confirm()}>
            {t("confirm")}
          </Button>
        </footer>
      </div>
    </Dialog>
  );
}
