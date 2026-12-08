import { localized } from "./localizedCopy.js";
import { useCallback, useRef, useState } from "react";
import type { Artboard } from "../contracts/project.js";
import { DEFAULT_ARTBOARD_BORDER_RADIUS } from "../contracts/artboard-appearance.js";
import type { Rect } from "../contracts/common.js";
import { DesignClient, errorMessage } from "./api.js";
import {
  incrementArtboardClipboardPaste,
  readArtboardClipboard,
  writeArtboardClipboard,
} from "./artboardClipboard.js";
import {
  readDotGridPreference,
  runPasteArtboardOp,
  saveDotGridPreference,
  type GhostPlacementState,
} from "./canvasPlacementOps.js";
import type { EnqueueWorkingCopyMutation } from "./workingCopyMutations.js";
import type { ArtboardPropertyEdit } from "./artboardPropertyEdits.js";
import type { ArtboardEdit } from "./projectArtboardEdits.js";
import type { OpenProject, Topology } from "./models.js";
import { useArtboardDrag } from "./useArtboardDrag.js";
import type { useArtboardCommands } from "./useArtboardCommands.js";
import { frameBounds, type CanvasScene, type SceneFrame } from "./scene.js";
import { computeSmartSnap } from "./smartGuides.js";
import type { CameraStore } from "./cameraStore.js";
import { groupLayout } from "./artboardSelectionGeometry.js";
import { screenCount } from "./CanvasSelectionOutline.js";

export type { GhostPlacementState } from "./canvasPlacementOps.js";

export function useCanvasPlacement({
  client,
  project,
  topology,
  scene,
  cameraStore,
  selectedCanvasId,
  selectedPageId,
  selectedArtboard,
  commands, enqueueMutation, editArtboardProperties,
  onSelectArtboard,
  onSelectCreatedArtboard,
  onApplyArtboardEdit,
  onRefresh,
  onNotice,
}: {
  client: DesignClient;
  project: OpenProject;
  topology: Topology;
  scene: CanvasScene;
  cameraStore: CameraStore;
  selectedCanvasId: string;
  selectedPageId: string;
  selectedArtboard: Artboard | undefined;
  commands: ReturnType<typeof useArtboardCommands>;
  enqueueMutation: EnqueueWorkingCopyMutation;
  editArtboardProperties: (board: Artboard, edit: ArtboardPropertyEdit) => Promise<boolean>;
  onSelectArtboard: (id: string) => void;
  onSelectCreatedArtboard: (id: string, pageId: string) => void;
  onApplyArtboardEdit: (edit: ArtboardEdit) => boolean;
  onRefresh: () => Promise<boolean>;
  onNotice: (message: string) => void;
}) {
  const [showDotGrid, setShowDotGrid] = useState<boolean>(readDotGridPreference);
  const [ghost, setGhost] = useState<GhostPlacementState | null>(null);
  const { begin, guides } = useArtboardDrag();
  const [pending, setBusy] = useState(false);
  const busy = commands.busy || pending;
  const lastCanvasPointRef = useRef<{ x: number; y: number } | null>(null);

  const canCreate = client.can("design_create_artboard");
  const canDuplicate = client.can("design_duplicate_artboard");
  const canEditAppearance = client.can("design_set_artboard_appearance");
  const canMutateTopology = commands.canDelete;
  const canSetReference = client.can("design_set_artboard_reference");

  const toggleDotGrid = useCallback(() => {
    setShowDotGrid((current) => {
      const next = !current;
      saveDotGridPreference(next);
      return next;
    });
  }, []);

  const applyDuplicate = useCallback(async (result: Awaited<ReturnType<typeof runPasteArtboardOp>>, pageId: string) => {
    if (!result.previousRevision || !onApplyArtboardEdit({ ...result, previousRevision: result.previousRevision })) await onRefresh();
    onSelectCreatedArtboard(result.artboardId, result.artboardPatch?.pageId ?? pageId);
  }, [onApplyArtboardEdit, onRefresh, onSelectCreatedArtboard]);

  const targetPageId = useCallback((): string | null => {
    if (selectedPageId) return selectedPageId;
    const first = topology.pages
      .map(({ value }) => value)
      .filter((page) => page.canvasId === selectedCanvasId)
      .toSorted((a, b) => a.order - b.order)[0];
    return first?.id ?? null;
  }, [selectedCanvasId, selectedPageId, topology.pages]);

  const siblingRects = useCallback(
    (exclude?: ReadonlySet<string>): Rect[] =>
      scene.frames
        .filter((frame) => !exclude?.has(frame.artboard.id))
        .map(frameBounds),
    [scene.frames],
  );

  const pageOffsetFor = useCallback(
    (pageId: string): { x: number; y: number } =>
      scene.groups.find((group) => group.page.id === pageId)?.offset ?? { x: 0, y: 0 },
    [scene.groups],
  );

  const cancelGhost = useCallback(() => {
    setGhost(null);
  }, []);

  const startCreateArtboard = useCallback(
    (preset?: { width: number; height: number; name?: string }) => {
      if (!canCreate || busy) return;
      const width = preset?.width ?? 1440;
      const height = preset?.height ?? 900;
      const siblings = siblingRects();
      const fallbackX = siblings.length
        ? Math.max(...siblings.map((rect) => rect.x + rect.width)) + 80
        : 120;
      const fallbackY = siblings[0]?.y ?? 120;
      const initial = lastCanvasPointRef.current
        ? {
            x: lastCanvasPointRef.current.x - width / 2,
            y: lastCanvasPointRef.current.y - height / 2,
          }
        : { x: fallbackX, y: fallbackY };
      const snap = computeSmartSnap(
        { x: initial.x, y: initial.y, width, height },
        siblings,
        { zoom: cameraStore.get().zoom },
      );
      setGhost({
        kind: "create",
        name: preset?.name ?? localized("Новый макет"),
        width,
        height,
        borderRadius: DEFAULT_ARTBOARD_BORDER_RADIUS,
        x: snap.x,
        y: snap.y,
        snap,
      });
    },
    [busy, cameraStore, canCreate, siblingRects],
  );

  const startCloneArtboard = useCallback(
    (source: Artboard, cloneContent: "full" | "empty_shell" = "full") => {
      if (!canDuplicate || busy) return;
      const frame = scene.frames.find((entry) => entry.artboard.id === source.id);
      const basePos = frame?.position ?? source.position;
      const width = source.viewport.width;
      const height = source.viewport.height;
      const pointer = lastCanvasPointRef.current;
      const snap = computeSmartSnap(
        {
          x: pointer ? pointer.x - width / 2 : basePos.x + width + 80,
          y: pointer ? pointer.y - height / 2 : basePos.y,
          width, height,
        },
        siblingRects(),
        { zoom: cameraStore.get().zoom },
      );
      setGhost({
        kind: "clone",
        sourceArtboardId: source.id,
        cloneContent,
        name: localized("%1 (копия)", source.name),
        width,
        height,
        borderRadius: source.borderRadius ?? DEFAULT_ARTBOARD_BORDER_RADIUS,
        x: snap.x,
        y: snap.y,
        snap,
      });
    },
    [busy, cameraStore, canDuplicate, scene.frames, siblingRects],
  );

  function startCloneGroup(frames: readonly SceneFrame[]) {
    if (!commands.group.canClone || busy || frames.length < 2) return;
    const layout = groupLayout(frames);
    if (!layout) return;
    const pointer = lastCanvasPointRef.current;
    const { width, height, members } = layout;
    const snap = computeSmartSnap({ width, height, x: pointer ? pointer.x - width / 2 : layout.x + width + 80,
      y: pointer ? pointer.y - height / 2 : layout.y }, siblingRects(), { zoom: cameraStore.get().zoom });
    setGhost({ kind: 'clone-group', name: screenCount(members.length), width, height, borderRadius: DEFAULT_ARTBOARD_BORDER_RADIUS,
      x: snap.x, y: snap.y, snap, members });
  }

  const updatePointer = useCallback(
    (canvasPoint: { x: number; y: number }, modifiers?: { bypass?: boolean; shift?: boolean }) => {
      lastCanvasPointRef.current = canvasPoint;
      setGhost((current) => {
        if (!current) return null;
        const snap = computeSmartSnap(
          {
            x: canvasPoint.x - current.width / 2,
            y: canvasPoint.y - current.height / 2,
            width: current.width,
            height: current.height,
          },
          siblingRects(),
          { zoom: cameraStore.get().zoom, bypass: modifiers?.bypass },
        );
        return { ...current, x: snap.x, y: snap.y, snap };
      });
    },
    [cameraStore, siblingRects],
  );

  const confirmGhostPlacement = useCallback(async (point: { x: number; y: number }, bypass: boolean) => {
    if (!ghost || busy) return;
    const snap = computeSmartSnap({
      x: point.x - ghost.width / 2, y: point.y - ghost.height / 2,
      width: ghost.width, height: ghost.height,
    }, siblingRects(), { zoom: cameraStore.get().zoom, bypass });
    const current = { ...ghost, x: snap.x, y: snap.y };
    const pageId = targetPageId();
    if (!pageId) {
      setGhost(null);
      return;
    }
    const offset = pageOffsetFor(pageId);
    const x = Math.round(current.x - offset.x);
    const y = Math.round(current.y - offset.y);
    setGhost(null);
    if (current.kind === "create") {
      await commands.create(current, pageId, x, y);
      return;
    }
    if (current.kind === 'clone-group') {
      await commands.group.clone(current.members, pageId, { x, y });
      return;
    }
    await commands.duplicate(current.sourceArtboardId, {
      targetCanvasId: selectedCanvasId, targetPageId: pageId, position: { x, y }, cloneContent: current.cloneContent,
    });
  }, [busy, cameraStore, commands, ghost, pageOffsetFor, selectedCanvasId, siblingRects, targetPageId]);

  const startDragArtboard = useCallback(
    (artboard: Artboard, event: React.PointerEvent, onClickArtboard: (id: string) => void, cloneOnAlt: boolean) => {
      if (event.button !== 0 || busy) return;
      if (cloneOnAlt && event.altKey && canDuplicate) {
        event.preventDefault();
        event.stopPropagation();
        startCloneArtboard(artboard, "full");
        return;
      }
      if (!canEditAppearance) return;
      const frame = scene.frames.find((entry) => entry.artboard.id === artboard.id);
      if (!frame) return;
      event.preventDefault();
      event.stopPropagation();
      const offset = pageOffsetFor(frame.page.id);
      if (event.currentTarget instanceof HTMLElement) event.currentTarget.setPointerCapture(event.pointerId);
      begin(event, frameBounds(frame), siblingRects(new Set([artboard.id])), cameraStore.get().zoom, point => {
        if (!point) { onClickArtboard(artboard.id); return; }
        onSelectArtboard(artboard.id);
        const position = { x: point.x - offset.x, y: point.y - offset.y };
        if (position.x !== artboard.position.x || position.y !== artboard.position.y) void commands.move(artboard, position);
      });
    },
    [begin, busy, cameraStore, canDuplicate, canEditAppearance, commands, onSelectArtboard, pageOffsetFor, scene.frames, siblingRects, startCloneArtboard],
  );

  function startDragGroup(frames: readonly SceneFrame[], event: React.PointerEvent, onClick: () => void) {
    if (event.button !== 0 || busy || !commands.group.canMove) return;
    if (event.altKey && commands.group.canClone) {
      event.preventDefault();
      event.stopPropagation();
      startCloneGroup(frames);
      return;
    }
    const layout = groupLayout(frames);
    if (!layout || !(event.currentTarget instanceof HTMLElement)) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.closest<HTMLElement>('.workspace')?.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    const ids = new Set(frames.map(frame => frame.artboard.id));
    begin(event, layout, siblingRects(ids), cameraStore.get().zoom, point => {
      if (!point) { onClick(); return; }
      commands.moveGroup(frames.map(frame => frame.artboard), { x: point.x - layout.x, y: point.y - layout.y });
    }, ids);
  }

  function copyGroup(frames: readonly SceneFrame[]) {
    const group = groupLayout(frames);
    const first = frames[0];
    if (!group || !first || frames.length < 2) return;
    writeArtboardClipboard({ workingCopyId: project.workingCopyId, sourceCanvasId: selectedCanvasId,
      sourcePageId: first.page.id, group });
    onNotice(localized('Скопировано: %1', screenCount(frames.length)));
  }

  const copyArtboard = useCallback(
    (target?: Artboard) => {
      const board = target ?? selectedArtboard;
      if (!board) return false;
      writeArtboardClipboard({
        workingCopyId: project.workingCopyId,
        sourceCanvasId: selectedCanvasId,
        sourcePageId: board.pageId,
        artboardId: board.id,
        artboardName: board.name,
        width: board.viewport.width,
        height: board.viewport.height,
      });
      onNotice(localized("Макет «%1» скопирован", board.name));
      return true;
    },
    [onNotice, project.workingCopyId, selectedArtboard, selectedCanvasId],
  );

  const pasteArtboard = useCallback(
    async (explicitCanvasPoint?: { x: number; y: number }, overridePageId?: string) => {
      if (!canDuplicate || busy) return false;
      const clip = readArtboardClipboard(project.workingCopyId);
      if (!clip) return false;
      const pageId = overridePageId ?? targetPageId();
      if (!pageId) return false;
      const offset = pageOffsetFor(pageId);
      const pasteGap = 32;
      const cascade = clip.pasteCount * pasteGap;
      if ('group' in clip) {
        if (!commands.group.canClone) return false;
        const { group } = clip;
        const x = explicitCanvasPoint ? explicitCanvasPoint.x - group.width / 2 : group.x + pasteGap;
        const y = explicitCanvasPoint ? explicitCanvasPoint.y - group.height / 2 : group.y + pasteGap;
        const saved = await commands.group.clone(group.members, pageId, {
          x: Math.round(x + cascade - offset.x), y: Math.round(y + cascade - offset.y),
        });
        if (saved) incrementArtboardClipboardPaste(clip);
        return saved ?? false;
      }
      const anchor = explicitCanvasPoint ?? lastCanvasPointRef.current;
      const x = Math.round((anchor ? anchor.x - clip.width / 2 + cascade : 160 + cascade) - offset.x);
      const y = Math.round((anchor ? anchor.y - clip.height / 2 + cascade : 120 + cascade) - offset.y);
      setBusy(true);
      try {
        return await enqueueMutation(async (contentRevision, isCurrent) => {
          const result = await runPasteArtboardOp(client, { ...project, contentRevision }, clip.artboardId, selectedCanvasId, pageId, x, y);
          if (!isCurrent()) return false;
          incrementArtboardClipboardPaste(clip);
          await applyDuplicate(result, pageId);
          return true;
        }) ?? false;
      } catch (reason) {
        onNotice(errorMessage(reason));
        return false;
      } finally {
        setBusy(false);
      }
    },
    [applyDuplicate, busy, canDuplicate, client, commands.group, enqueueMutation, onNotice, pageOffsetFor, project, selectedCanvasId, targetPageId],
  );

  const duplicateNearby = useCallback(
    (source: Artboard) => {
      if (!canDuplicate || busy) return;
      return commands.duplicate(source.id);
    },
    [busy, canDuplicate, commands],
  );

  const toggleReference = useCallback(
    async (artboard: Artboard) => {
      if (!canSetReference || busy) return;
      setBusy(true);
      try {
        const isReference = !artboard.reference?.enabled;
        await editArtboardProperties(artboard, { reference: {
          isReference, referenceNote: isReference ? artboard.reference?.note : undefined,
        } });
      } catch (reason) {
        onNotice(errorMessage(reason));
      } finally {
        setBusy(false);
      }
    },
    [busy, canSetReference, editArtboardProperties, onNotice],
  );

  return {
    showDotGrid,
    toggleDotGrid,
    ghost,
    dragGuides: guides,
    busy,
    canCreate,
    canDuplicate,
    canMutateTopology,
    canSetReference,
    hasClipboard: () => Boolean(readArtboardClipboard(project.workingCopyId)),
    startCreateArtboard,
    startCloneArtboard,
    startCloneGroup,
    cancelGhost,
    updatePointer,
    confirmGhostPlacement,
    startDragArtboard,
    startDragGroup,
    copyArtboard,
    copyGroup,
    pasteArtboard,
    duplicateNearby,
    deleteArtboard: commands.remove,
    toggleReference,
  };
}
