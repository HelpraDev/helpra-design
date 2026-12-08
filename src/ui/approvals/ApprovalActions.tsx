import { ActionMenu, Badge, Button as UiButton, type ActionMenuItem } from "@helpra/ui/primitives";
import { localized } from "../localizedCopy.js";
import { useLayoutEffect, useRef, useState } from "react";
import type { WorkflowStatus } from "../../contracts/workflow.js";
import type { DesignClient } from "../api.js";
import { Icon } from "../primitives.js";
import { ReviewAttachmentGallery } from "../ReviewAttachments.js";
import { ApprovalNoteComposer } from "./ApprovalNoteComposer.js";
import { ApprovalAgentDelivery } from "./ApprovalAgentDelivery.js";
import { RevisionComposer } from "./RevisionComposer.js";
import { PendingApprovalDelivery } from "./PendingApprovalDelivery.js";
import { cancelApprovalAdvance, pendingApprovalFor, useApprovalDelivery, type ApprovalHandoff } from "./useApprovalDelivery.js";
import type { RevisionPool } from "./revisionComposerState.js";
import { useCanvasSurface } from "../external/canvas-surface.js";
import type { SaveApprovalNote } from "./useApprovalsPanel.js";
import { hasProjectPermission } from "../external/useProjectAccess.js";
import { useWorkflowText } from "../workflow/workflowCopy.js";
import { canAssignCategory, choiceCategory, choiceStatusId,
  workflowStatusName, type ApprovalChoice, type ApprovalRowItem } from "../workflow/workflowPresentation.js";

export type SetApprovalStatus = (
  artboardId: string,
  status: ApprovalChoice,
  note?: string,
  attachmentIds?: readonly string[],
) => Promise<boolean>;


export function ApprovalActions({
  client,
  workingCopyId,
  item,
  busy,
  error,
  onClearError,
  onSetStatus,
  onSaveNote,
  onDeliveryComplete,
  inlineDraftOpen,
  statuses,
  pool,
  active,
}: {
  client?: DesignClient;
  workingCopyId?: string;
  item: ApprovalRowItem;
  busy: boolean;
  error: string;
  onClearError: () => void;
  onSetStatus: SetApprovalStatus;
  onSaveNote?: SaveApprovalNote;
  onDeliveryComplete: (artboardId: string, operationId: string) => void;
  inlineDraftOpen: boolean;
  statuses?: readonly WorkflowStatus[];
  pool?: RevisionPool;
  active: boolean;
}) {
  const text = useWorkflowText();
  const { portal } = useCanvasSurface();
  const [draft, setDraft] = useState<{ choice: ApprovalChoice; text: string; savedApproval: ApprovalRowItem } | null>(null);
  const history = useApprovalDelivery(client, workingCopyId);
  const pending = pendingApprovalFor(history, item.artboardId);
  const latest = history.find(entry => entry.artboardId === item.artboardId);
  const deliveryStatus = client && workingCopyId && latest?.phase === "discussion" && !("poolCanvasId" in latest.intent)
    ? <ApprovalAgentDelivery key={latest.operationId} client={client} workingCopyId={workingCopyId}
      item={latest} advanceAllowed={!draft && !inlineDraftOpen && active} onComplete={onDeliveryComplete} /> : undefined;
  const moreActions = useRef<HTMLDivElement>(null);
  const reworkButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const revision = draft && choiceCategory(draft.choice) === "needs_rework";
  const canManageQueue = !client || hasProjectPermission(client, "canvas.edit");
  const choice = item.statusDetails?.explicit ? item.statusDetails : item.status;
  const canWriteNote = canAssignCategory(item.status, canManageQueue);
  const choices = statuses?.filter(status => canAssignCategory(status.category, canManageQueue));

  useLayoutEffect(() => {
    if (!active) {
      setDraft(null);
      restoreFocus.current = false;
    } else if (!draft && restoreFocus.current) {
      restoreFocus.current = false;
      (reworkButton.current ?? moreActions.current?.querySelector("button"))?.focus({ preventScroll: true });
    }
  }, [active, draft]);

  function openNote() {
    cancelAdvance();
    onClearError();
    setDraft({ choice, text: item.comment ?? "", savedApproval: item });
  }

  function changeStatus(status: ApprovalChoice) {
    setDraft(null);
    void onSetStatus(item.artboardId, status);
  }

  function requestRework() {
    if (!pending) cancelAdvance();
    onClearError();
    setDraft({
      choice: item.status === "needs_rework" ? choice : "needs_rework",
      text: item.status === "needs_rework" ? (item.comment ?? "") : "",
      savedApproval: item,
    });
  }

  function cancelAdvance() {
    if (client && workingCopyId) cancelApprovalAdvance(client, workingCopyId, item.artboardId);
  }

  function hideNote() {
    onClearError();
    setDraft(null);
    if (revision) {
      restoreFocus.current = true;
      return;
    }
    const returnToRework = choiceCategory(draft?.choice ?? null) === "needs_rework" || item.status === "needs_rework";
    const overflow = moreActions.current?.querySelector<HTMLButtonElement>("button");
    const target = (returnToRework ? reworkButton.current : null) ?? overflow;
    target?.focus();
  }

  function recover(completed: Extract<ApprovalHandoff, { phase: "discussion" }>) {
    if ("poolCanvasId" in completed.intent) onDeliveryComplete(completed.artboardId, completed.operationId);
  }

  const savedAttachments = item.attachments ?? item.approval?.attachments;
  const actionsLabel = localized("Другие действия");
  const actions: ActionMenuItem[] = [];
  if (canManageQueue && !statuses && item.explicitStatus !== "in_progress") {
    actions.push({ id: "in_progress", label: localized("В работу"), onSelect: () => changeStatus("in_progress") });
  }
  if (canManageQueue && !statuses && item.status !== "pending_approval") {
    actions.push({ id: "pending_approval", label: localized("На одобрение"), onSelect: () => changeStatus("pending_approval") });
  }
  if (canWriteNote) {
    actions.push({ id: "note", label: item.comment ? localized("Изменить заметку") : localized("Добавить заметку"), onSelect: openNote });
  }
  if (canManageQueue && item.explicitStatus) {
    actions.push({ id: "clear", label: localized("Снять статус"), onSelect: () => changeStatus(null) });
  }
  const statusActions = choices?.map(status => {
    const active = Boolean(item.statusDetails?.explicit && item.statusDetails.statusId === status.statusId);
    return { id: status.statusId, label: workflowStatusName(status, text), checked: active, disabled: active,
      onSelect: () => changeStatus(status) };
  }) ?? [];

  return (
    <footer className="approvals-footer" data-testid="approvals-active-actions" data-revision-open={Boolean(revision) || undefined} aria-busy={busy || undefined}>
      {error && !revision && !pending && <p className="approvals-error" role="alert">{error}</p>}
      {!revision && pending && client && workingCopyId &&
        <PendingApprovalDelivery client={client} workingCopyId={workingCopyId} item={pending} busy={busy}
          onComplete={recover} onDismiss={requestRework} />}
      {!revision && !pending && deliveryStatus}
      {savedAttachments && savedAttachments.length > 0 && !draft && (
        <ReviewAttachmentGallery attachments={savedAttachments} />
      )}
      {active && draft && (revision ? (
        <RevisionComposer key={choiceStatusId(draft.choice)} client={client} workingCopyId={workingCopyId}
          initialText={draft.text} savedApproval={draft.savedApproval} pending={pending} error={error}
          deliveryStatus={deliveryStatus} onRecovered={recover} onClearError={onClearError}
          busy={busy} pool={onSaveNote && item.canvasId ? pool : undefined} onClose={hideNote}
          onSave={(text, attachmentIds, intent, draftContext) => onSaveNote
            ? onSaveNote(item.artboardId, draft.choice, text, attachmentIds,
              intent === "pool" ? { poolCanvasId: item.canvasId } : intent, draftContext).then(result => result.saved)
            : onSetStatus(item.artboardId, draft.choice, text, attachmentIds)}
        />
      ) : (
        <ApprovalNoteComposer key={choiceStatusId(draft.choice)} client={client} workingCopyId={workingCopyId}
          rework={false} initialText={draft.text} busy={busy}
          onSave={(text, attachmentIds, intent) => onSaveNote
            ? onSaveNote(item.artboardId, draft.choice, text, attachmentIds, intent).then(result => result.saved)
            : onSetStatus(item.artboardId, draft.choice, text, attachmentIds)}
          onClose={hideNote}
        />
      ))}
      {!revision && <div className="approvals-action-row">
        {item.status === "approved" ? (
          <Badge size="sm" tone="success" icon={<Icon name="check" size={15} />}>
            {item.statusDetails ? workflowStatusName(item.statusDetails, text) : localized("Одобрено")}
          </Badge>
        ) : (
          <UiButton variant="primary" size="sm" type="button" className="approvals-approve-btn" onClick={() => changeStatus("approved")}>
            <Icon name="check" size={15} />{localized("Одобрить")}</UiButton>
        )}
        {item.status !== "approved" && <UiButton variant="secondary" size="sm" type="button"
          className="approvals-rework-btn" ref={reworkButton} onClick={() => void requestRework()}>
          {localized("На переделку")}</UiButton>}
        {(actions.length > 0 || statusActions.length > 0) && <div ref={moreActions} className="approvals-more">
          <ActionMenu sections={[{ id: "actions", items: actions }, { id: "statuses", items: statusActions }]}
            triggerAppearance="plain" triggerLabel={actionsLabel} menuLabel={actionsLabel} portalContainer={portal}
            popupClassName="approvals-menu"
            renderTrigger={({ title: _title, style: _style, ...buttonProps }) => <UiButton variant="ghost" size="sm" {...buttonProps}
              className="approvals-icon-btn approvals-more-btn" data-tooltip={actionsLabel}>
              <Icon name="more" />
            </UiButton>} />
        </div>}
      </div>}
    </footer>
  );
}
