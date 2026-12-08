import { browserUuid } from '../../shared/browser-uuid.js';
import type { EnqueueWorkingCopyMutation } from "../workingCopyMutations.js";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { listArtboardApprovalsOutputSchema } from "../../contracts/artboard-approval.js";
import { workflowReviewSchema, type WorkflowStatus } from "../../contracts/workflow.js";
import type { DesignClient } from "../api.js";
import { ApiError } from "../ApiError.js";
import type { OpenProject, Topology } from "../models.js";
import { publicSandbox } from "../publicSandbox.js";
import { hasProjectPermission } from "../external/useProjectAccess.js";
import { activeStatuses, canAssignCategory, choiceCategory, choiceStatusId,
  type ApprovalChoice, type ApprovalRowItem } from "../workflow/workflowPresentation.js";
import { useWorkflowReview } from "../workflow/useWorkflowReview.js";
import { useWorkflowText } from "../workflow/workflowCopy.js";
import { workflowError } from "../workflow/workflowError.js";
import type { ApprovalCommitUpdate } from "./approvalOrder.js";
import { createApprovalErrorScope } from "./approvalErrorScope.js";
import type { ReviewPanelView } from "./reviewPanelView.js";
import {
  buildOptimisticApprovalItem,
  deriveApprovalSections,
  nextPendingArtboardId,
  type ApprovalSections,
} from "./approvalUtils.js";

import { approvalMutationSchema, cancelApprovalAdvance, resumeApprovalDelivery, saveDeliveryNote, takeApprovalAdvance,
  type ApprovalNoteDraft, type ApprovalNoteIntent } from "./useApprovalDelivery.js";

export type ReviewSaveDraft = ApprovalNoteDraft & { onConflict?: () => void };

export type SaveApprovalNote = (artboardId: string, choice: ApprovalChoice, text: string,
  attachments?: readonly string[], delivery?: ApprovalNoteIntent, draft?: ReviewSaveDraft) => Promise<{ saved: boolean }>;

export interface FlyToRequest {
  artboardId: string;
  serial: number;
  instant?: boolean;
  pin?: { x: number; y: number };
}

export function useApprovalsPanel({
  client,
  project,
  topology,
  workflowChanges,
  view,
  setView,
  onApplyApproval,
  enqueueMutation,
  selectedArtboardId,
  onSelectArtboard,
  onFlyTo,
  onBeforeOpen,
  observedRenderId,
}: {
  client: DesignClient;
  project: OpenProject;
  topology: Topology;
  workflowChanges: number;
  view: ReviewPanelView;
  setView: (view: ReviewPanelView) => void;
  onApplyApproval: (update: ApprovalCommitUpdate) => void;
  enqueueMutation: EnqueueWorkingCopyMutation;
  selectedArtboardId: string;
  onSelectArtboard: (id: string) => boolean;
  onFlyTo?: (artboardId: string) => void;
  onBeforeOpen: () => void;
  observedRenderId?: (artboardId: string) => string | undefined;
}) {
  const open = view !== "closed";
  const text = useWorkflowText();
  const workflow = useWorkflowReview(client, project.workingCopyId, project.contentRevision, workflowChanges);
  const { snapshot, enabled, apply, reload } = workflow;
  const statuses = useMemo(() => snapshot ? activeStatuses(snapshot.catalog) : undefined, [snapshot?.catalog]);
  const workflowItems = useMemo(() => new Map(snapshot?.review.items.map(item => [item.artboardId, item])), [snapshot?.review.items]);
  const [pendingCount, setPendingCount] = useState(0);
  const [error, setError] = useState<{ artboardId: string; message: string }>();
  const [errorScope] = useState(createApprovalErrorScope);
  const [inlineDraftOpen, setInlineDraftOpen] = useState(false);
  const inlineDraftRef = useRef(false);
  const [optimistic, setOptimistic] = useState<Map<string, ApprovalRowItem>>(
    () => new Map(),
  );
  const optimisticRef = useRef(optimistic);
  const [flyToRequest, setFlyToRequest] = useState<FlyToRequest | null>(null);
  const serialRef = useRef(0);
  const scopeRef = useRef({
    workingCopyId: project.workingCopyId,
    generation: 0,
    pendingWrites: new Map<string, Promise<boolean>>(),
  });
  const topologyRef = useRef(topology);
  topologyRef.current = topology;
  const itemsRef = useRef(workflowItems);
  itemsRef.current = workflowItems;
  const selectedIdRef = useRef(selectedArtboardId);
  selectedIdRef.current = selectedArtboardId;
  const onSelectArtboardRef = useRef(onSelectArtboard);
  onSelectArtboardRef.current = onSelectArtboard;
  const onFlyToRef = useRef(onFlyTo);
  onFlyToRef.current = onFlyTo;

  if (scopeRef.current.workingCopyId !== project.workingCopyId) {
    scopeRef.current = {
      workingCopyId: project.workingCopyId,
      generation: scopeRef.current.generation + 1,
      pendingWrites: new Map(),
    };
    optimisticRef.current = new Map();
  }

  const sections: ApprovalSections = useMemo(
    () => deriveApprovalSections(topology, optimistic, workflowItems),
    [topology, optimistic, workflowItems],
  );
  const canEdit = enabled ? Boolean(snapshot && client.can("design_set_artboard_workflow")) : client.can("design_set_artboard_approval");
  const canManageQueue = hasProjectPermission(client, "canvas.edit");
  const displayItems = useMemo(() => new Map(sections.items.map(item => [item.artboardId, item])), [sections.items]);
  const busy = pendingCount > 0;
  const clearError = useCallback(() => {
    errorScope.clear();
    setError(undefined);
  }, [errorScope]);
  useLayoutEffect(clearError, [clearError, project.workingCopyId, selectedArtboardId, view]);

  const cancelAdvanceForInlineDraft = useCallback((artboardId: string) => {
    const { workingCopyId } = scopeRef.current;
    const active = selectedIdRef.current;
    cancelApprovalAdvance(client, workingCopyId, artboardId);
    if (active !== artboardId) cancelApprovalAdvance(client, workingCopyId, active);
  }, [client]);
  const trackInlineDraft = useCallback((open: boolean) => {
    inlineDraftRef.current = open;
    setInlineDraftOpen(open);
  }, []);

  const toggle = useCallback(() => {
    if (!open) onBeforeOpen();
    setView(open ? "closed" : "review");
  }, [open, onBeforeOpen, setView]);

  const close = useCallback(() => setView("closed"), [setView]);

  const focusArtboard = useCallback(
    (artboardId: string) => {
      if (!onSelectArtboardRef.current(artboardId)) return;
      if (onFlyToRef.current) {
        onFlyToRef.current(artboardId);
        return;
      }
      serialRef.current += 1;
      setFlyToRequest({ artboardId, serial: serialRef.current });
    },
    [],
  );
  const advanceActiveApproval = useCallback((artboardId: string, next?: string | null) => {
    if (!next || inlineDraftRef.current || selectedIdRef.current !== artboardId ||
      !deriveApprovalSections(topologyRef.current, optimisticRef.current, itemsRef.current).pending.some(item => item.artboardId === next)) return;
    focusArtboard(next);
  }, [focusArtboard]);
  const completeApprovalDelivery = useCallback((artboardId: string, operationId: string) => {
    const next = takeApprovalAdvance(client, project.workingCopyId, artboardId, operationId);
    if (scopeRef.current.workingCopyId === project.workingCopyId) advanceActiveApproval(artboardId, next);
  }, [advanceActiveApproval, client, project.workingCopyId]);

  const consumeFlyTo = useCallback((serial: number) => {
    setFlyToRequest((current) => (current?.serial === serial ? null : current));
  }, []);

  const persistStatus = useCallback(
    (
      artboardIds: string[],
      choice: ApprovalChoice,
      note?: string,
      attachmentIds?: readonly string[],
      intent?: ApprovalNoteIntent,
      nextArtboardId?: string | null,
      draft?: ReviewSaveDraft,
    ): Promise<boolean> => {
      const status = choiceCategory(choice);
      const statusId = choiceStatusId(choice);
      const firstId = artboardIds[0];
      if (!firstId || !canEdit || !canAssignCategory(status, canManageQueue)) return Promise.resolve(false);
      const workingCopyId = scopeRef.current.workingCopyId;
      const handoffEnabled = !publicSandbox && Boolean(intent && (note?.trim() || attachmentIds?.length));
      const renderId = handoffEnabled ? observedRenderId?.(firstId) : undefined;
      const external = client.identity?.mode === "external";
      const operationId = handoffEnabled || external ? "approval-" + browserUuid() : undefined;
      const generation = scopeRef.current.generation;
      const selectionAtStart = selectedIdRef.current;

      let nextFocusId: string | null = null;
      let retainedItem: ApprovalRowItem | undefined;
      if (artboardIds.length === 1 && (status === "approved" || (status === "needs_rework" && (note !== undefined || attachmentIds?.length)))) {
        const beforeSections = deriveApprovalSections(
          topologyRef.current,
          optimisticRef.current,
          itemsRef.current,
        );
        const currentItem = beforeSections.items.find(item => item.artboardId === firstId);
        const statusChanged = status === "approved"
          ? (currentItem?.statusDetails?.statusId ?? currentItem?.status) !== statusId
          : currentItem?.status !== status;
        if (statusChanged) {
          nextFocusId = nextArtboardId === undefined ? nextPendingArtboardId(beforeSections.pending, firstId) : nextArtboardId;
          if (nextFocusId) retainedItem = currentItem;
        }
      }

      const targetStatus: WorkflowStatus | undefined = statuses?.find(item => item.statusId === (statusId ?? "in_progress"));
      const writes = new Map(artboardIds.flatMap(id => {
        // Keep the selected row and its queue position in sync until the server confirms the move.
        if (retainedItem) return [[id, { ...retainedItem }] as const];
        const item = buildOptimisticApprovalItem(topologyRef.current, id, status, note);
        if (!item) return [];
        const statusDetails = targetStatus && { ...targetStatus, explicit: statusId !== null };
        return [[id, { ...item, statusDetails }] as const];
      }));
      const nextMap = new Map([...optimisticRef.current, ...writes]);
      optimisticRef.current = nextMap;
      setOptimistic(nextMap);
      function clearOptimistic() {
        const remaining = new Map(optimisticRef.current);
        for (const [id, item] of writes) if (remaining.get(id) === item) remaining.delete(id);
        optimisticRef.current = remaining;
        setOptimistic(remaining);
      }
      const attempt = errorScope.begin(firstId);
      setError(undefined);
      setPendingCount((count) => count + 1);

      const trimmed = note?.trim();
      let statusSaved = false;
      const { pendingWrites } = scopeRef.current;
      let confirmStatusWrite: (confirmed: boolean) => void = () => {};
      const confirmation = new Promise<boolean>(resolve => { confirmStatusWrite = resolve; });
      for (const id of artboardIds) pendingWrites.set(id, confirmation);
      function settleStatusWrite(confirmed: boolean) {
        for (const id of artboardIds) {
          if (pendingWrites.get(id) === confirmation) pendingWrites.delete(id);
        }
        confirmStatusWrite(confirmed);
      }
      return enqueueMutation(async (expectedRevision, isCurrent) => {
        const payload = {
          workingCopyId, expectedRevision, operationId,
          expectedArtboardApprovalVersion: draft?.approvalVersion,
          ...(trimmed ? { note: trimmed } : {}),
          ...(attachmentIds ? { attachmentIds: [...attachmentIds] } : {}),
        };
        const review = snapshot ? await client.operation("design_get_artboard_workflow", { workingCopyId, limit: 1 }, workflowReviewSchema)
          : external ? await client.operation("design_list_artboard_approvals", { workingCopyId }, listArtboardApprovalsOutputSchema) : undefined;
        const expectedReviewRevision = review?.reviewRevision;
        const identity = artboardIds.length > 1 ? { artboardIds: [...artboardIds] } : { artboardId: firstId };
        const legacy = { ...payload, ...identity, status, expectedReviewRevision,
          observedApprovalReviewSequence: external ? undefined : draft?.reviewSequence };
        const request = snapshot && operationId && expectedReviewRevision ? { workflowOperation: {
          ...payload, operationId, artboardIds, statusId, expectedWorkflowVersion: snapshot.catalog.workflowVersion, expectedReviewRevision,
        } } : { approvalOperation: legacy };
        const saved = publicSandbox
          ? { result: await client.operation("design_set_artboard_approval", legacy, approvalMutationSchema), workflow: undefined, handoff: undefined }
          : await saveDeliveryNote(client, request, handoffEnabled ? intent : undefined, renderId, {
            draft, advanceTo: selectionAtStart === firstId && errorScope.accepts(attempt) ? nextFocusId ?? undefined : undefined,
          });
        statusSaved = true;
        const current = isCurrent() && scopeRef.current.generation === generation;
        const advanceTo = current && selectedIdRef.current === selectionAtStart
          && optimisticRef.current.get(firstId) === writes.get(firstId) ? nextFocusId : null;
        if (current) {
          if (saved.workflow) apply(saved.workflow);
          else onApplyApproval(saved.result);
          clearOptimistic();
        }
        settleStatusWrite(current);
        if (saved.handoff) {
          const completed = await resumeApprovalDelivery(client, workingCopyId, saved.handoff);
          if (completed && "poolCanvasId" in completed.intent && isCurrent() && errorScope.accepts(attempt)) {
            completeApprovalDelivery(firstId, completed.operationId);
          }
        } else if (advanceTo && !inlineDraftRef.current && isCurrent() && errorScope.accepts(attempt) && selectedIdRef.current === selectionAtStart) {
          focusArtboard(advanceTo);
        }
        return current;
      }).then(result => result ?? false).catch((reason: unknown) => {
        if (scopeRef.current.generation !== generation) return false;
        if (writes.size === 0 || [...writes].some(([id, item]) => optimisticRef.current.get(id) === item)) {
          clearOptimistic();
        }
        if (errorScope.accepts(attempt)) {
          if (!statusSaved && draft?.onConflict && reason instanceof ApiError && reason.status === 409 && reason.code === "review_conflict") {
            draft.onConflict();
          } else setError({ artboardId: firstId, message: workflowError(reason, text) });
        }
        if (enabled) reload();
        return false;
      }).finally(() => {
        settleStatusWrite(false);
        setPendingCount((count) => Math.max(0, count - 1));
      });
    },
    [canEdit, canManageQueue, client, completeApprovalDelivery, errorScope, focusArtboard, onApplyApproval, enqueueMutation,
      observedRenderId, snapshot, statuses, enabled, apply, reload, text],
  );
  const setStatus = useCallback((artboardId: string, choice: ApprovalChoice, note?: string, ids?: readonly string[], nextArtboardId?: string | null) =>
    persistStatus([artboardId], choice, note, ids, undefined, nextArtboardId), [persistStatus]);
  const setBatchStatus = useCallback((ids: string[], choice: ApprovalChoice) => persistStatus(ids, choice), [persistStatus]);
  const saveNoteWithDelivery: SaveApprovalNote = useCallback(async (artboardId, choice, note, ids, intent, draft) => ({
    saved: await persistStatus([artboardId], choice, note, ids, intent, undefined, draft),
  }), [persistStatus]);

  useEffect(() => {
    const empty = new Map<string, ApprovalRowItem>();
    optimisticRef.current = empty;
    setOptimistic(empty);
  }, [project.workingCopyId]);

  return {
    client,
    workingCopyId: project.workingCopyId,
    open,
    toggle,
    close,
    canEdit,
    busy,
    error: error?.message ?? "",
    errorFor: (artboardId: string) => error?.artboardId === artboardId ? error.message : "",
    clearError,
    displayItems,
    statuses,
    workflow,
    canManageQueue,
    sections,
    flyToRequest,
    focusArtboard,
    consumeFlyTo,
    setStatus,
    approvalWriteFor: (artboardId: string) => scopeRef.current.pendingWrites.get(artboardId),
    setBatchStatus,
    saveNoteWithDelivery,
    completeApprovalDelivery,
    cancelAdvanceForInlineDraft,
    trackInlineDraft,
    inlineDraftOpen,
  };
}
