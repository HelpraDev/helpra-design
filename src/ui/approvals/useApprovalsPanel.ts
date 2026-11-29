import type { EnqueueWorkingCopyMutation } from "../workingCopyMutations.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import {
  artboardApprovalCountsSchema,
  artboardApprovalItemSchema,
  type ArtboardApprovalItem,
  type ArtboardApprovalStatus,
} from "../../contracts/artboard-approval.js";
import { revisionSchema } from "../../contracts/common.js";
import { DesignClient, errorMessage } from "../api.js";
import type { OpenProject, Topology } from "../models.js";
import type { ApprovalCommitUpdate } from "./approvalOrder.js";
import {
  buildOptimisticApprovalItem,
  deriveApprovalSections,
  nextPendingArtboardId,
  type ApprovalSections,
} from "./approvalUtils.js";

const approvalMutationSchema = z.object({
  workingCopyId: z.string(),
  previousRevision: revisionSchema,
  contentRevision: revisionSchema,
  reviewSequence: z.number().int().nonnegative(),
  updated: z.array(artboardApprovalItemSchema),
  counts: artboardApprovalCountsSchema,
});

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
  onApplyApproval,
  enqueueMutation,
  onSelectArtboard,
  onFlyTo,
  onBeforeOpen,
}: {
  client: DesignClient;
  project: OpenProject;
  topology: Topology;
  onApplyApproval: (update: ApprovalCommitUpdate) => void;
  enqueueMutation: EnqueueWorkingCopyMutation;
  onSelectArtboard: (id: string) => boolean;
  onFlyTo?: (artboardId: string) => void;
  onBeforeOpen: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [error, setError] = useState("");
  const [optimistic, setOptimistic] = useState<Map<string, ArtboardApprovalItem>>(
    () => new Map(),
  );
  const optimisticRef = useRef(optimistic);
  const [flyToRequest, setFlyToRequest] = useState<FlyToRequest | null>(null);
  const serialRef = useRef(0);
  const artboardSerialRef = useRef(new Map<string, number>());
  const scopeRef = useRef({
    workingCopyId: project.workingCopyId,
    generation: 0,
  });
  const topologyRef = useRef(topology);
  topologyRef.current = topology;
  const onSelectArtboardRef = useRef(onSelectArtboard);
  onSelectArtboardRef.current = onSelectArtboard;
  const onFlyToRef = useRef(onFlyTo);
  onFlyToRef.current = onFlyTo;

  if (scopeRef.current.workingCopyId !== project.workingCopyId) {
    scopeRef.current = {
      workingCopyId: project.workingCopyId,
      generation: scopeRef.current.generation + 1,
    };
    optimisticRef.current = new Map();
  }

  const sections: ApprovalSections = useMemo(
    () => deriveApprovalSections(topology, optimistic),
    [topology, optimistic],
  );
  const canEdit = client.can("design_set_artboard_approval");
  const busy = pendingCount > 0;
  const clearError = useCallback(() => setError(""), []);

  const toggle = useCallback(() => {
    setOpen((previous) => {
      const next = !previous;
      if (next) onBeforeOpen();
      return next;
    });
  }, [onBeforeOpen]);

  const close = useCallback(() => setOpen(false), []);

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

  const consumeFlyTo = useCallback((serial: number) => {
    setFlyToRequest((current) => (current?.serial === serial ? null : current));
  }, []);

  const setStatus = useCallback(
    (
      artboardId: string,
      status: ArtboardApprovalStatus | null,
      note?: string,
      attachmentIds?: readonly string[],
    ): Promise<boolean> => {
      if (!canEdit) return Promise.resolve(false);
      const workingCopyId = scopeRef.current.workingCopyId;
      const generation = scopeRef.current.generation;
      const requestSerial = (artboardSerialRef.current.get(artboardId) ?? 0) + 1;
      artboardSerialRef.current.set(artboardId, requestSerial);

      // Compute next pending queue target synchronously from latest optimistic state
      // so rapid "Approve -> Approve -> Approve" and submitted rework clicks advance cleanly without races.
      let nextPendingId: string | null = null;
      if (status === "approved" || (status === "needs_rework" && (note !== undefined || attachmentIds?.length))) {
        const beforeSections = deriveApprovalSections(
          topologyRef.current,
          optimisticRef.current,
        );
        const currentItem = beforeSections.items.find((item) => item.artboardId === artboardId);
        if (
          (status === "approved" && currentItem?.status !== "approved") ||
          (status === "needs_rework" && currentItem?.status !== "needs_rework")
        ) {
          nextPendingId = nextPendingArtboardId(beforeSections.pending, artboardId);
        }
      }

      // Optimistic UI update at 0 ms before the network request runs.
      const optimisticItem = buildOptimisticApprovalItem(
        topologyRef.current,
        artboardId,
        status,
        note,
      );
      if (optimisticItem) {
        const nextMap = new Map(optimisticRef.current);
        nextMap.set(artboardId, optimisticItem);
        optimisticRef.current = nextMap;
        setOptimistic(nextMap);
      }
      if (nextPendingId) {
        focusArtboard(nextPendingId);
      }
      setError("");
      setPendingCount((count) => count + 1);

      const trimmed = note?.trim();
      return enqueueMutation(async (expectedRevision, isCurrent) => {
        const result = await client.operation(
          "design_set_artboard_approval",
          {
            workingCopyId,
            artboardId,
            status,
            expectedRevision,
            ...(trimmed ? { note: trimmed } : {}),
            ...(attachmentIds?.length ? { attachmentIds: [...attachmentIds] } : {}),
          },
          approvalMutationSchema,
        );
        if (!isCurrent() || scopeRef.current.generation !== generation) return false;
        onApplyApproval(result);
        if (artboardSerialRef.current.get(artboardId) === requestSerial) {
          if (optimisticRef.current.has(artboardId)) {
            const nextMap = new Map(optimisticRef.current);
            nextMap.delete(artboardId);
            optimisticRef.current = nextMap;
            setOptimistic(nextMap);
          }
        }
        return true;
      }).then(result => result ?? false).catch((reason: unknown) => {
        if (scopeRef.current.generation !== generation) return false;
        if (artboardSerialRef.current.get(artboardId) === requestSerial) {
          if (optimisticRef.current.has(artboardId)) {
            const nextMap = new Map(optimisticRef.current);
            nextMap.delete(artboardId);
            optimisticRef.current = nextMap;
            setOptimistic(nextMap);
          }
          setError(errorMessage(reason));
        }
        return false;
      }).finally(() => {
        setPendingCount((count) => Math.max(0, count - 1));
      });
    },
    [canEdit, client, focusArtboard, onApplyApproval, enqueueMutation],
  );

  useEffect(() => {
    setError("");
    artboardSerialRef.current.clear();
    const empty = new Map<string, ArtboardApprovalItem>();
    optimisticRef.current = empty;
    setOptimistic(empty);
  }, [project.workingCopyId]);

  useEffect(() => {
    if (!open) return;
    const onEscape = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !event.isComposing &&
        !document.querySelector("dialog[open]") &&
        !(Object.hasOwn(HTMLElement.prototype, "popover") && document.querySelector(":popover-open"))
      ) {
        event.preventDefault();
        setOpen(false);
      }
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, [open]);

  return {
    client,
    workingCopyId: project.workingCopyId,
    open,
    setOpen,
    toggle,
    close,
    canEdit,
    busy,
    error,
    clearError,
    optimisticApprovals: optimistic,
    sections,
    flyToRequest,
    focusArtboard,
    consumeFlyTo,
    setStatus,
  };
}
