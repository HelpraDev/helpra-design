import { Button as UiButton, Disclosure } from "@helpra/ui/primitives";
import { localized } from "../localizedCopy.js";
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ArtboardApprovalStatus } from "../../contracts/artboard-approval.js";
import { workflowDefaults, type WorkflowStatus } from "../../contracts/workflow.js";
import type { DesignClient } from "../api.js";
import { IconButton, Button, Icon } from "../primitives.js";
import { CanvasTopologyStatus } from "../CanvasLoading.js";
import type { Topology } from "../models.js";
import type { EnqueueWorkingCopyMutation } from "../workingCopyMutations.js";
import { EventList } from "../workflow/EventList.js";
import { StatusSettings } from "../workflow/StatusSettings.js";
import { TrashPanel } from "../workflow/TrashPanel.js";
import { WorkflowBatchActions } from "../workflow/WorkflowBatchActions.js";
import { useWorkflowText } from "../workflow/workflowCopy.js";
import { workflowError } from "../workflow/workflowError.js";
import { choiceCategory, groupApprovalItems, workflowStatusName,
  type ApprovalChoice } from "../workflow/workflowPresentation.js";
import { ApprovalActions, type SetApprovalStatus } from "./ApprovalActions.js";
import { cancelApprovalAdvance } from "./useApprovalDelivery.js";
import type { SaveApprovalNote } from "./useApprovalsPanel.js";
import type { RevisionPool } from "./revisionComposerState.js";
import type { ReviewPanelView } from "./reviewPanelView.js";
import { overlayMotion } from "../motion.js";
import { useExitPresence } from "../useExitPresence.js";
import { useScrollFade } from "../useScrollFade.js";
import { QuickReworkPopover } from "./QuickReworkPopover.js";
import { ApprovalRow } from "./ApprovalRow.js";
import { ApprovalStatusGlyph } from "./ApprovalStatusGlyph.js";
import { ReviewMenu } from "./ReviewMenu.js";
import {
  APPROVAL_SECTION_TITLES,
  type ApprovalSections,
} from "./approvalUtils.js";

interface Props {
  client?: DesignClient;
  workingCopyId?: string;
  sections: ApprovalSections;
  selectedId: string;
  canEdit: boolean;
  busy: boolean;
  error: string;
  errorFor: (artboardId: string) => string;
  onClearError: () => void;
  onFocusArtboard: (artboardId: string) => void;
  onSetStatus: SetApprovalStatus;
  onSaveNote?: SaveApprovalNote;
  onDeliveryComplete: (artboardId: string, operationId: string) => void;
  inlineDraftOpen: boolean;
  active: boolean;
  pool?: RevisionPool;
  onClose: () => void;
  workflow?: {
    client: DesignClient;
    workingCopyId: string;
    projectName: string;
    topology: Topology;
    statuses?: readonly WorkflowStatus[];
    error?: unknown;
    reload: () => void;
    changes: number;
    view: ReviewPanelView;
    onView: (view: ReviewPanelView) => void;
    enqueueMutation: EnqueueWorkingCopyMutation;
    onRestored: () => Promise<boolean>;
    canManageQueue: boolean;
    onSetBatchStatus: (ids: string[], status: ApprovalChoice) => Promise<boolean>;
  };
}

const EMPTY_SECTION_LABELS: Record<ArtboardApprovalStatus, string> = {
  get pending_approval() { return localized("Все макеты просмотрены"); },
  get in_progress() { return localized("Нет макетов в работе"); },
  get needs_rework() { return localized("Нет макетов на переделку"); },
  get approved() { return localized("Пока нет одобренных макетов"); },
};

export function ApprovalsPanel({
  client,
  workingCopyId,
  sections,
  selectedId,
  canEdit,
  busy,
  error,
  errorFor,
  onClearError,
  onFocusArtboard,
  onSetStatus,
  onSaveNote,
  onDeliveryComplete,
  inlineDraftOpen,
  active,
  pool,
  onClose,
  workflow,
}: Props) {
  const text = useWorkflowText();
  const listsReady = useContext(CanvasTopologyStatus) === "ready" && (!workflow || Boolean(workflow.statuses));
  const [expanded, setExpanded] = useState<Record<ArtboardApprovalStatus, boolean>>({
    pending_approval: true,
    in_progress: true,
    needs_rework: false,
    approved: false,
  });
  const [nowMs, setNowMs] = useState(Date.now);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [quickRework, setQuickRework] = useState<{ id: string; anchor: HTMLButtonElement; sequence: number }>();
  const quickReworkSequence = useRef(0);
  const lastQuickRework = useRef(quickRework);
  useLayoutEffect(() => { if (quickRework) lastQuickRework.current = quickRework; }, [quickRework]);
  const reworkPresent = useExitPresence(Boolean(quickRework), overlayMotion.popup.exit);
  const displayedRework = quickRework ?? lastQuickRework.current;
  const [filter, setFilter] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [batch, setBatch] = useState<Set<string>>();
  const canReadTrash = workflow?.client.can("design_list_trash");
  const canManageStatuses = workflow?.client.can("design_manage_workflow_statuses");
  const view = workflow?.view === "trash" && !canReadTrash ? "history" : workflow?.view ?? "review";
  useScrollFade(scrollRef, { bothEdges: true, enabled: active && view === "review" });
  const statuses = workflow?.statuses ?? [];
  const activeFilter = statuses.find(status => status.statusId === filter);
  const inBatch = Boolean(batch && canEdit);
  const selectedIds = sections.items.filter(item => batch?.has(item.artboardId)).map(item => item.artboardId);
  const closeQuickRework = useCallback(() => {
    setQuickRework(current => current === quickRework ? undefined : current);
    quickRework?.anchor.focus({ preventScroll: true });
    onClearError();
  }, [quickRework, onClearError]);
  const { pending, inProgress, rework, approved, items } = sections;
  const groups = [
    ["pending_approval", pending],
    ["in_progress", inProgress],
    ["needs_rework", rework],
    ["approved", approved],
  ] as const;
  const selectedItem = items.find((item) => item.artboardId === selectedId);
  const selectedStatus = selectedItem?.status;
  const selectedSectionExpanded = selectedStatus ? expanded[selectedStatus] : false;
  const pendingIndex = pending.findIndex((item) => item.artboardId === selectedId);
  const queuePosition = pending.length > 0 && pendingIndex === -1 ? "–" : pendingIndex + 1;
  const stepQueue = useCallback((direction: -1 | 1) => {
    if (pending.length === 0) return;
    const start = direction === 1 ? 0 : pending.length - 1;
    const index = pendingIndex < 0 ? start : (pendingIndex + direction + pending.length) % pending.length;
    const target = pending[index];
    if (!target) return;
    setExpanded((previous) => (previous.pending_approval ? previous : { ...previous, pending_approval: true }));
    onFocusArtboard(target.artboardId);
  }, [onFocusArtboard, pending, pendingIndex]);

  const handleSetStatus: SetApprovalStatus = useCallback((artboardId, status, note, attachmentIds) => {
    if (client && workingCopyId) cancelApprovalAdvance(client, workingCopyId, artboardId);
    if (choiceCategory(status) === "approved" && pending.some((item) => item.artboardId !== artboardId)) {
      setExpanded((previous) => (previous.pending_approval ? previous : { ...previous, pending_approval: true }));
    }
    return onSetStatus(artboardId, status, note, attachmentIds);
  }, [client, onSetStatus, pending, workingCopyId]);

  useEffect(() => {
    if (!selectedId || !selectedSectionExpanded) return;
    const container = scrollRef.current;
    if (!container) return;
    const row = Array.from(container.querySelectorAll<HTMLElement>("[data-approval-item]"))
      .find((element) => element.dataset.approvalItem === selectedId);
    row?.scrollIntoView({ block: "nearest" });
  }, [selectedId, selectedSectionExpanded, view]);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (view !== "review") return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey ||
        document.querySelector("dialog[open], [data-modal-id]") ||
        (event.target instanceof HTMLElement && (
          event.target.isContentEditable || event.target.matches("input, textarea, select")
        ))) return;

      if ((!event.altKey && event.key === "[") || (event.altKey && event.key === "ArrowLeft")) {
        event.preventDefault();
        stepQueue(-1);
      } else if ((!event.altKey && event.key === "]") || (event.altKey && event.key === "ArrowRight")) {
        event.preventDefault();
        stepQueue(1);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [stepQueue, view]);

  function mark(id: string) {
    setBatch(previous => {
      if (!previous) return;
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else if (next.size < 200) next.add(id);
      return next;
    });
  }

  function chooseView(next: ReviewPanelView) {
    setQuickRework(undefined);
    workflow?.onView(next);
  }

  return (
    <aside className="approvals-panel" aria-label={localized("Ревью макетов")} data-canvas-overlay>
      <header className="approvals-header scroll-fade-head">
        {view === "review" ? <div className="approvals-queue-nav" role="group" aria-label={localized("Очередь на одобрение")}>
          <IconButton size="sm"
            type="button"
            className="approvals-icon-btn approvals-step-previous"
            aria-label={localized("Предыдущий на одобрение")}
            aria-keyshortcuts="["
            data-tooltip={localized("Предыдущий на одобрение")}
            disabled={!pending.length}
            onClick={() => stepQueue(-1)} icon={<Icon name="arrow" size={14} />} />
          <span className="approvals-queue-pos" data-testid="approvals-queue-position" aria-live="polite">
            {queuePosition} / {pending.length}
          </span>
          <IconButton size="sm"
            type="button"
            className="approvals-icon-btn"
            aria-label={localized("Следующий на одобрение")}
            aria-keyshortcuts="]"
            data-tooltip={localized("Следующий на одобрение")}
            disabled={!pending.length}
            onClick={() => stepQueue(1)} icon={<Icon name="arrow" size={14} />} />
        </div> : <span className="workflow-view-title">{text(view === "trash" ? "trash" : "history")}</span>}
        <div className="approvals-header-actions">
          {workflow && <ReviewMenu view={view} canReadTrash={Boolean(canReadTrash)} onView={chooseView}
            onSettings={canManageStatuses ? () => setSettingsOpen(true) : undefined}
            onBatch={view === "review" && workflow.statuses && canEdit ? () => {
              setQuickRework(undefined);
              setBatch(batch ? undefined : new Set());
            } : undefined}
            inBatch={inBatch} statuses={workflow.statuses} filter={activeFilter?.statusId ?? ""} onFilter={setFilter} />}
          <IconButton size="sm" type="button" className="approvals-icon-btn" aria-label={localized("Закрыть панель ревью")} onClick={onClose} icon={<Icon name="close" size={16} />} />
        </div>
      </header>

      {workflow && view === "history" && <EventList client={workflow.client} workingCopyId={workflow.workingCopyId}
        selectedId={selectedId} topology={workflow.topology} projectName={workflow.projectName} changes={workflow.changes} />}
      {workflow && view === "trash" && canReadTrash && <TrashPanel client={workflow.client} workingCopyId={workflow.workingCopyId}
        topology={workflow.topology} projectName={workflow.projectName} changes={workflow.changes}
        enqueueMutation={workflow.enqueueMutation} onRestored={workflow.onRestored} />}
      {view === "review" && <>
        <div ref={scrollRef} className="approvals-scroll scroll-fade helpra-scroll-edges">
          {workflow && !workflow.statuses && !workflow.error && <p role="status" className="workflow-feed-state">{text("loading")}</p>}
          {Boolean(workflow?.error) && workflow && <div className="workflow-feed-state">
            <p role="alert" className="workflow-error">{workflowError(workflow.error, text)}</p>
            <Button variant="ghost" onClick={workflow.reload}>{text("retry")}</Button>
          </div>}
          {groups.map(([status, all]) => {
            if (activeFilter && activeFilter.category !== status) return null;
            const list = activeFilter ? all.filter(item => (item.statusDetails?.statusId ?? item.status) === activeFilter.statusId) : all;
            const customGroups = statuses.filter(item => item.category === status);
            const buckets = customGroups.length ? groupApprovalItems(list, customGroups) : [{ status: undefined, items: list }];
            const isExpanded = Boolean(activeFilter) || expanded[status];
            return (
              <section key={status} className="approvals-section" data-approval-section={status}>
                <UiButton variant="ghost" size="sm"
                  type="button"
                  className="approvals-section-toggle"
                  aria-expanded={isExpanded}
                  onClick={() => {
                    if (activeFilter) setFilter("");
                    setExpanded(previous => ({ ...previous, [status]: !isExpanded }));
                  }}
                >
                  <span>{workflow ? text(status) : APPROVAL_SECTION_TITLES[status]}{(listsReady || list.length > 0) && ` · ${list.length}`}</span>
                  <Icon name="arrow" size={13} />
                </UiButton>
                <Disclosure open={isExpanded} foldsAway>
                  {list.length ? buckets.map(({ status: bucket, items: rows }) => (
                  <div key={bucket?.statusId ?? status} data-workflow-group={bucket?.statusId}>
                    {bucket && (customGroups.length > 1 || activeFilter || bucket.name !== workflowDefaults[bucket.category].name) && <h3 className="workflow-group-title">
                      <ApprovalStatusGlyph status={bucket.category} color={bucket.color} size={12} />
                      {workflowStatusName(bucket, text)} · {rows.length}
                    </h3>}
                    <ul className="approvals-list" role="list">
                      {rows.map((item) => (
                        <ApprovalRow
                          key={item.artboardId}
                          item={item}
                          selected={item.artboardId === selectedId}
                          canEdit={canEdit && !inBatch}
                          nowMs={nowMs}
                          onSelect={onFocusArtboard}
                          onQuickApprove={(id) => void handleSetStatus(id, "approved")}
                          reworkOpen={quickRework?.id === item.artboardId}
                          onQuickRework={(id, anchor) => {
                            if (client && workingCopyId) {
                              cancelApprovalAdvance(client, workingCopyId, id);
                              if (selectedId !== id) cancelApprovalAdvance(client, workingCopyId, selectedId);
                            }
                            onClearError();
                            const sequence = ++quickReworkSequence.current;
                            setQuickRework(current => current?.id === id ? undefined : { id, anchor, sequence });
                          }}
                          onMark={inBatch ? () => mark(item.artboardId) : undefined}
                          marked={batch?.has(item.artboardId) ?? false}
                          markDisabled={selectedIds.length >= 200 && !batch?.has(item.artboardId)}
                        />
                      ))}
                    </ul>
                  </div>
                )) : listsReady && <p className="approvals-empty">{activeFilter ? text("noStatusItems") : EMPTY_SECTION_LABELS[status]}</p>}
                </Disclosure>
              </section>
            );
          })}
        </div>

        {canEdit && reworkPresent && displayedRework && (
          <QuickReworkPopover key={displayedRework.sequence} anchor={displayedRework.anchor} open={Boolean(quickRework)}
            client={client} workingCopyId={workingCopyId} busy={busy} error={errorFor(displayedRework.id)} onClose={closeQuickRework}
            onSave={(text, attachments, intent) => onSaveNote
              ? onSaveNote(displayedRework.id, "needs_rework", text, attachments, intent).then(result => result.saved)
              : handleSetStatus(displayedRework.id, "needs_rework", text, attachments)}
          />
        )}
        {workflow && inBatch && <WorkflowBatchActions statuses={statuses} ids={selectedIds} canEditCanvas={workflow.canManageQueue} busy={busy}
          onApply={workflow.onSetBatchStatus} onClose={() => setBatch(undefined)} />}
        {inBatch && error && <p className="approvals-error" role="alert">{error}</p>}
        {canEdit && !inBatch && selectedItem && (
          <ApprovalActions
            key={JSON.stringify([workingCopyId, selectedItem.artboardId])}
            client={client}
            workingCopyId={workingCopyId}
            item={selectedItem}
            busy={busy}
            error={errorFor(selectedItem.artboardId)}
            onClearError={onClearError}
            onSetStatus={handleSetStatus}
            onSaveNote={onSaveNote}
            onDeliveryComplete={onDeliveryComplete}
            inlineDraftOpen={inlineDraftOpen}
            statuses={workflow?.statuses}
            active={active}
            pool={pool}
          />
        )}
      </>}
      {workflow && canManageStatuses && settingsOpen && <StatusSettings client={workflow.client} workingCopyId={workflow.workingCopyId}
        changes={workflow.changes} canMove={workflow.client.can("design_set_artboard_workflow")} onClose={() => setSettingsOpen(false)} />}
    </aside>
  );
}
