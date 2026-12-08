import { browserUuid } from '../../shared/browser-uuid.js';
import { useCallback, useRef, useState } from "react";
import type { ArtboardApprovalStatus } from "../../contracts/artboard-approval.js";
import { workflowCatalogSchema, type ManageWorkflowStatuses, type WorkflowCatalog, type WorkflowStatus } from "../../contracts/workflow.js";
import { ApprovalStatusGlyph } from "../approvals/ApprovalStatusGlyph.js";
import type { DesignClient } from "../api.js";
import { AccountIconButton, AccountSkeleton } from "../external/AccountControls.js";
import { useCachedResource } from "../external/resource-cache.js";
import { Button, Dialog } from "../primitives.js";
import { useWorkflowText } from "./workflowCopy.js";
import { workflowError } from "./workflowError.js";
import { activeStatuses, workflowStatusName } from "./workflowPresentation.js";
import { archiveStatusCommand, reorderWithinCategory } from "./workflowSettings.js";
import { WorkflowStatusForm, type StatusFields } from "./WorkflowStatusForm.js";
import "./workflow.css";

type SettingsView = { catalog: WorkflowCatalog } & (
  | { kind: "create"; category: ArtboardApprovalStatus }
  | { kind: "edit" | "archive"; status: WorkflowStatus }
);

export function StatusSettings({ client, workingCopyId, canMove, changes = 0, onClose }: {
  client: DesignClient; workingCopyId: string; canMove: boolean; changes?: number; onClose: () => void;
}) {
  const text = useWorkflowText();
  const [view, setView] = useState<SettingsView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const trigger = useRef<string>(undefined);
  const pending = useRef(false);
  const read = useCallback((signal: AbortSignal) => client.operation("design_list_workflow_statuses",
    { workingCopyId, includeUsage: true }, workflowCatalogSchema, signal), [client, workingCopyId]);
  const resource = useCachedResource(`workflow:statuses:${workingCopyId}:${client.projectAccess?.aclVersion ?? ""}`, workflowCatalogSchema, read, changes);
  const catalog = resource.data;
  function open(next: SettingsView, focusId = document.activeElement?.id) {
    trigger.current = focusId;
    setView(next);
    setError(undefined);
  }
  function back() {
    setView(undefined);
    setError(undefined);
    // Restore focus after the list is mounted again.
    requestAnimationFrame(() => {
      if (trigger.current) document.getElementById(trigger.current)?.focus({ preventScroll: true });
    });
  }

  async function save(command: ManageWorkflowStatuses, fromForm = false) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const saved = await client.operation("design_manage_workflow_statuses", command, workflowCatalogSchema);
      resource.update(() => saved);
      if (fromForm) back();
    } catch (reason) {
      setError(reason);
    } finally {
      pending.current = false;
      setBusy(false);
      void resource.refresh(true);
    }
  }

  function edit(fields: StatusFields) {
    if (!view || view.kind === "archive") return;
    const current = view.catalog;
    const preconditions = { workingCopyId, expectedWorkflowVersion: current.workflowVersion, operationId: browserUuid() };
    void save(view.kind === "create" ? { action: "create", ...preconditions, ...fields } : {
      action: "update", ...preconditions, ...fields, statusId: view.status.statusId, expectedReviewRevision: current.usage?.reviewRevision,
      expectedAffectedCount: current.usage?.countsByStatus[view.status.statusId] ?? 0,
    }, true);
  }

  function reorder(status: WorkflowStatus, direction: -1 | 1) {
    if (!catalog) return;
    const statusIds = reorderWithinCategory(catalog.statuses, status, direction);
    if (statusIds) void save({ workingCopyId, action: "reorder", category: status.category, statusIds,
      operationId: browserUuid(), expectedWorkflowVersion: catalog.workflowVersion });
  }

  const statuses = catalog ? activeStatuses(catalog) : [];
  const editStatus = view && view.kind !== "create" ? view.status : undefined;
  const count = editStatus ? view?.catalog.usage?.countsByStatus[editStatus.statusId] ?? 0 : 0;
  const replacement = view?.kind === "archive" ? view.catalog.statuses.find(status => status.statusId === view.status.category) : undefined;
  const title = view ? text(view.kind === "create" ? "addStatus" : view.kind === "edit" ? "editStatus" : "archiveStatus") : text("settings");
  const cause = error ?? resource.failure?.error;
  const failure = cause ? workflowError(cause, text) : "";

  return <Dialog title={title} className="workflow-settings" onClose={onClose} closeDisabled={busy}>
    <div className="dialog-body">
      {view?.kind === "archive" ? <div className="workflow-status-form">
        <strong>{workflowStatusName(view.status, text)}</strong>
        {replacement && <p className="workflow-muted">{text("archiveConfirm", count, workflowStatusName(replacement, text))}</p>}
        {failure && <p className="workflow-error" role="alert">{failure}</p>}
        <footer>
          <Button onClick={back} disabled={busy} autoFocus>{text("cancel")}</Button>
          <Button variant="danger" disabled={busy || !replacement}
            onClick={() => void save(archiveStatusCommand(workingCopyId, view.catalog, view.status, browserUuid()), true)}>{text("archive")}</Button>
        </footer>
      </div> : view ? <WorkflowStatusForm categories={view.catalog.categories} original={editStatus}
        startingCategory={view.kind === "create" ? view.category : view.status.category} canMove={canMove}
        count={count} busy={busy} error={failure} onSave={edit} onBack={back} /> : <>
        {failure && <p className="workflow-error" role="alert">{failure}</p>}
        {!catalog && (failure ? <Button onClick={() => { setError(undefined); void resource.refresh(true); }}>{text("retry")}</Button>
          : client.identity?.mode === "external" ? <AccountSkeleton rows={3} /> : <p role="status">{text("loading")}</p>)}
        {catalog?.categories.map(category => {
          const group = statuses.filter(status => status.category === category);
          return <section className="workflow-settings-group" key={category} aria-label={text(category)}>
            <header>
              <h3>{text(category)}</h3>
              <Button variant="ghost" icon="plus" id={`workflow-add-${category}`} disabled={busy}
                aria-label={`${text("addStatus")} · ${text(category)}`}
                onClick={() => open({ kind: "create", category, catalog })}>{text("addStatus")}</Button>
            </header>
            <ul className="workflow-settings-list">{group.map((status, index) => {
              const name = workflowStatusName(status, text);
              return <li key={status.statusId} data-workflow-status-row={status.statusId}>
                <ApprovalStatusGlyph status={category} color={status.color} />
                <div className="workflow-status-identity">
                  <strong>{name}</strong>
                  <small>{[status.isDefault ? text("defaultStatus") : "", text("assigned", catalog.usage?.countsByStatus[status.statusId] ?? 0)].filter(Boolean).join(" · ")}</small>
                </div>
                <div className="workflow-status-tools">
                  <AccountIconButton label={`${text("up")} · ${name}`} icon="arrow" disabled={busy || index === 0} onClick={() => reorder(status, -1)} />
                  <AccountIconButton label={`${text("down")} · ${name}`} icon="arrow" disabled={busy || index === group.length - 1} onClick={() => reorder(status, 1)} />
                  <Button variant="ghost" icon="pencil" id={`workflow-edit-${status.statusId}`} disabled={busy}
                    aria-label={`${text("editStatus")} · ${name}`} data-tooltip={text("editStatus")}
                    onClick={() => open({ kind: "edit", status, catalog })} />
                  {!status.isDefault && <AccountIconButton label={`${text("archiveStatus")} · ${name}`} icon="trash" disabled={busy}
                    onClick={() => open({ kind: "archive", status, catalog }, `workflow-add-${category}`)} />}
                </div>
              </li>;
            })}</ul>
          </section>;
        })}
      </>}
    </div>
  </Dialog>;
}
