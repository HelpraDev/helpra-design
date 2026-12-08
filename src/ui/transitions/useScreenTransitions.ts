import { browserUuid } from '../../shared/browser-uuid.js';
import type { EnqueueWorkingCopyMutation } from "../workingCopyMutations.js";
import { localized } from "../localizedCopy.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { revisionSchema } from "../../contracts/common.js";
import {
  artboardTransitionsPatchSchema,
  type ArtboardTransitionsPatch,
  type ScreenTransition,
} from "../../contracts/screen-transition.js";
import type { PreviewMode, PreviewNavigateArtboard } from "../../contracts/render.js";
import { DesignClient, errorMessage } from "../api.js";
import type { OpenProject, Topology } from "../models.js";
import { canvasForArtboard } from "../scene.js";
import {
  buildArtboardNameMap,
  frameTransitions,
  popTransitionHistory,
  pushTransitionHistory,
  type TransitionHistoryEntry,
} from "./transitionUtils.js";

const transitionMutationSchema = z.object({
  previousRevision: revisionSchema,
  contentRevision: revisionSchema,
  updatedArtboards: z.array(artboardTransitionsPatchSchema),
});

export interface TransitionCommitUpdate {
  previousRevision: string;
  contentRevision: string;
  updatedArtboards: ArtboardTransitionsPatch[];
}

export interface SaveTransitionRequest {
  artboardId: string;
  transitionId?: string;
  nodeId?: string;
  instanceId?: string;
  selector?: string;
  targetArtboardId: string | null;
  label?: string | null;
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']"));
}

function optimisticApply(
  existing: readonly ScreenTransition[],
  request: SaveTransitionRequest,
): ScreenTransition[] {
  const next = existing.map((item) => ({ ...item }));
  const sameKey = (item: ScreenTransition) => {
    if (request.transitionId && item.id === request.transitionId) return true;
    if (request.nodeId) {
      return item.nodeId === request.nodeId && (item.instanceId ?? undefined) === (request.instanceId ?? undefined);
    }
    return Boolean(request.selector && !item.nodeId && item.selector === request.selector);
  };
  if (request.targetArtboardId === null) {
    return next.filter((item) => !sameKey(item));
  }
  const index = next.findIndex(sameKey);
  const trimmedLabel = typeof request.label === "string" ? request.label.trim() : "";
  const prev = index >= 0 ? next[index] : undefined;
  const entry: ScreenTransition = {
    id: request.transitionId ?? prev?.id ?? `tr-opt-${browserUuid()}`,
    ...(request.nodeId ? { nodeId: request.nodeId } : {}),
    ...(request.instanceId ? { instanceId: request.instanceId } : {}),
    ...(request.selector ? { selector: request.selector } : {}),
    targetArtboardId: request.targetArtboardId,
    ...(trimmedLabel ? { label: trimmedLabel } : {}),
    updatedAt: new Date().toISOString(),
    updatedBy: "human",
  };
  if (index >= 0) next[index] = entry;
  else next.push(entry);
  return next;
}

export function useScreenTransitions({
  client,
  project,
  topology,
  mode,
  onApplyTransitions,
  enqueueMutation,
  onFocusArtboard,
  onNotice,
}: {
  client: DesignClient;
  project: OpenProject;
  topology: Topology;
  mode: PreviewMode;
  onApplyTransitions: (update: TransitionCommitUpdate) => void;
  enqueueMutation: EnqueueWorkingCopyMutation;
  onFocusArtboard: (artboardId: string, instant?: boolean) => boolean;
  onNotice: (message: string) => void;
}) {
  const [history, setHistory] = useState<TransitionHistoryEntry[]>([]);
  const historyRef = useRef(history);
  historyRef.current = history;
  const [pendingCount, setPendingCount] = useState(0);
  const [error, setError] = useState("");
  const [optimistic, setOptimistic] = useState<Map<string, ScreenTransition[]>>(() => new Map());
  const optimisticRef = useRef(optimistic);
  const serialRef = useRef(new Map<string, number>());
  const topologyRef = useRef(topology);
  topologyRef.current = topology;
  const modeRef = useRef(mode);
  modeRef.current = mode;

  const scopeRef = useRef({
    workingCopyId: project.workingCopyId,
    generation: 0,
  });

  if (scopeRef.current.workingCopyId !== project.workingCopyId) {
    scopeRef.current = {
      workingCopyId: project.workingCopyId,
      generation: scopeRef.current.generation + 1,
    };
    optimisticRef.current = new Map();
  }

  useEffect(() => {
    historyRef.current = [];
    setHistory([]);
    setError("");
    serialRef.current.clear();
    const empty = new Map<string, ScreenTransition[]>();
    optimisticRef.current = empty;
    setOptimistic(empty);
  }, [project.workingCopyId]);

  const canEdit = client.can("design_set_screen_transitions");
  const busy = pendingCount > 0;
  const artboardNames = useMemo(() => buildArtboardNameMap(topology), [topology]);

  const navigateToArtboard = useCallback(
    (sourceArtboardId: string, event: PreviewNavigateArtboard) => {
      const currentTopology = topologyRef.current;
      const targetBoard = currentTopology.artboards.find(({ value }) => value.id === event.targetArtboardId)?.value;
      if (!targetBoard) {
        onNotice(localized("Целевой экран «%1» не найден в проекте.", event.targetArtboardId));
        return false;
      }
      if (targetBoard.id === sourceArtboardId) return false;
      const sourceBoard = currentTopology.artboards.find(({ value }) => value.id === sourceArtboardId)?.value;
      const focused = onFocusArtboard(targetBoard.id, Boolean(event.instant));
      if (!focused) return false;
      if (sourceBoard) {
        const sourceCanvasId = canvasForArtboard(currentTopology, sourceBoard.id);
        const nextHistory = pushTransitionHistory(historyRef.current, {
          artboardId: sourceBoard.id,
          artboardName: sourceBoard.name,
          canvasId: sourceCanvasId,
          pageId: sourceBoard.pageId,
        });
        historyRef.current = nextHistory;
        setHistory(nextHistory);
      }
      return true;
    },
    [onFocusArtboard, onNotice],
  );

  const jumpToTarget = useCallback(
    (sourceArtboardId: string, targetArtboardId: string) => {
      return navigateToArtboard(sourceArtboardId, {
        targetArtboardId,
        triggerKind: "explicit",
        instant: modeRef.current === "view",
      });
    },
    [navigateToArtboard],
  );

  const goBack = useCallback(() => {
    const popped = popTransitionHistory(historyRef.current);
    historyRef.current = popped.rest;
    setHistory(popped.rest);
    if (!popped.previous) return false;
    const entry = popped.previous;
    const exists = topologyRef.current.artboards.some(({ value }) => value.id === entry.artboardId);
    if (!exists) {
      onNotice(localized("Предыдущий экран «%1» больше не найден.", entry.artboardName));
      return false;
    }
    return onFocusArtboard(entry.artboardId, modeRef.current === "view");
  }, [onFocusArtboard, onNotice]);

  const clearHistory = useCallback(() => {
    historyRef.current = [];
    setHistory([]);
  }, []);

  useEffect(() => {
    if (!history.length) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        event.key === "ArrowLeft" &&
        !event.defaultPrevented &&
        !isEditableEventTarget(event.target) &&
        !document.querySelector("dialog[open], [data-modal-id]")
      ) {
        event.preventDefault();
        goBack();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [history.length, goBack]);

  const saveTransition = useCallback(
    (request: SaveTransitionRequest): Promise<boolean> => {
      if (!canEdit) return Promise.resolve(false);
      const workingCopyId = scopeRef.current.workingCopyId;
      const generation = scopeRef.current.generation;
      const artboard = topologyRef.current.artboards.find(({ value }) => value.id === request.artboardId)?.value;
      if (!artboard) return Promise.resolve(false);

      const requestSerial = (serialRef.current.get(request.artboardId) ?? 0) + 1;
      serialRef.current.set(request.artboardId, requestSerial);

      const currentList = frameTransitions(artboard, optimisticRef.current);
      const nextList = optimisticApply(currentList, request);
      const nextMap = new Map(optimisticRef.current);
      nextMap.set(request.artboardId, nextList);
      optimisticRef.current = nextMap;
      setOptimistic(nextMap);
      setError("");
      setPendingCount((count) => count + 1);

      return enqueueMutation(async (expectedRevision, isCurrent) => {
        const payload: Record<string, unknown> = {
          workingCopyId,
          artboardId: request.artboardId,
          expectedRevision,
          targetArtboardId: request.targetArtboardId,
          ...(request.transitionId && !request.transitionId.startsWith("tr-opt-")
            ? { transitionId: request.transitionId }
            : {}),
          ...(request.nodeId ? { nodeId: request.nodeId } : {}),
          ...(request.instanceId ? { instanceId: request.instanceId } : {}),
          ...(request.selector ? { selector: request.selector } : {}),
          ...(request.label !== undefined ? { label: request.label } : {}),
        };
        const result = await client.operation(
          "design_set_screen_transitions",
          payload,
          transitionMutationSchema,
        );
        if (!isCurrent() || scopeRef.current.generation !== generation) return false;
        onApplyTransitions({
          previousRevision: result.previousRevision,
          contentRevision: result.contentRevision,
          updatedArtboards: result.updatedArtboards,
        });
        if (serialRef.current.get(request.artboardId) === requestSerial) {
          if (optimisticRef.current.has(request.artboardId)) {
            const cleared = new Map(optimisticRef.current);
            cleared.delete(request.artboardId);
            optimisticRef.current = cleared;
            setOptimistic(cleared);
          }
        }
        return true;
      }).then(result => result ?? false).catch((reason: unknown) => {
        if (scopeRef.current.generation !== generation) return false;
        if (serialRef.current.get(request.artboardId) === requestSerial) {
          if (optimisticRef.current.has(request.artboardId)) {
            const reverted = new Map(optimisticRef.current);
            reverted.delete(request.artboardId);
            optimisticRef.current = reverted;
            setOptimistic(reverted);
          }
          setError(errorMessage(reason));
        }
        return false;
      }).finally(() => {
        setPendingCount((count) => Math.max(0, count - 1));
      });
    },
    [canEdit, client, onApplyTransitions, enqueueMutation],
  );

  return {
    canEdit,
    busy,
    error,
    clearError: useCallback(() => setError(""), []),
    optimisticTransitions: optimistic,
    artboardNames,
    history,
    navigateToArtboard,
    jumpToTarget,
    goBack,
    clearHistory,
    saveTransition,
  };
}
