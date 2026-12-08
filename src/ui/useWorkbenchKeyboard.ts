import { useEffect, useEffectEvent, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { AnnotationValue } from "../contracts/annotations.js";
import type { DrawingColorToken } from "../contracts/review.js";
import type { DesignClient } from "./api.js";
import type { useApprovalsPanel } from "./approvals/useApprovalsPanel.js";
import type { DrawingHistoryAction } from "./drawing/drawingHistory.js";
import { DRAWING_COLORS } from "./drawing/drawingUtils.js";
import type { DrawingTool } from "./drawing/shapePoints.js";
import type { useDrawingText } from "./drawing/useDrawingText.js";
import { hasProjectPermission } from "./external/useProjectAccess.js";
import { historyShortcut } from "./historyShortcut.js";
import { isTypingTarget } from "./keyboardTarget.js";
import { openNativePopover } from "./usePopover.js";
import type { SceneFrame } from "./scene.js";
import type { useArtboardCommands } from "./useArtboardCommands.js";
import type { useArtboardSelection } from "./useArtboardSelection.js";
import type { useCanvasAnnotations } from "./useCanvasAnnotations.js";
import type { useCanvasPlacement } from "./useCanvasPlacement.js";
import type { useProject } from "./useProject.js";
import type { useWorkbench } from "./useWorkbench.js";

type WorkbenchKeyEvent = Pick<KeyboardEvent, "altKey" | "code" | "composedPath" | "ctrlKey" | "defaultPrevented" |
  "isComposing" | "isTrusted" | "key" | "keyCode" | "metaKey" | "preventDefault" | "repeat" | "shiftKey" | "stopPropagation" | "target">;
type ArtboardCommands = ReturnType<typeof useArtboardCommands>;

interface WorkbenchKeyboard {
  visible: boolean;
  fullscreen: boolean;
  playMode: boolean;
  client: DesignClient;
  editor: Pick<ReturnType<typeof useWorkbench>, "mode" | "sidebarOpen" | "panMode" | "regionMode" | "threadId" |
    "target" | "node" | "artboard" | "scene" | "selectedPageId" | "setSidebarOpen" | "setInspectorOpen" |
    "setPanMode" | "setRegionMode" | "setMode" | "closeComment">;
  annotations: Pick<ReturnType<typeof useCanvasAnnotations>, "editing" | "cancel" | "readOnly" | "busy">;
  approvals: Pick<ReturnType<typeof useApprovalsPanel>, "open" | "close">;
  commands: Pick<ArtboardCommands, "replay" | "canDelete" | "remove"> & {
    group: Pick<ArtboardCommands["group"], "canDelete" | "canClone" | "remove">;
  };
  placement: Pick<ReturnType<typeof useCanvasPlacement>, "ghost" | "cancelGhost" | "copyGroup" | "startCloneGroup" |
    "copyArtboard" | "canDuplicate" | "hasClipboard" | "pasteArtboard" | "duplicateNearby" | "canCreate" | "startCreateArtboard">;
  drawing: {
    pencilMode: boolean;
    pencilComposerOpen: boolean;
    drawingCount: number;
    drawingRedoCount: number;
    drawingGestureActive: boolean;
    drawingText: Pick<ReturnType<typeof useDrawingText>, "label" | "select" | "remove">;
    dispatchDrawing: Dispatch<DrawingHistoryAction>;
    closeDrawingComposer: () => void;
    exitPencilMode: () => void;
    confirmDrawing: () => void;
    selectDrawingTool: (tool: DrawingTool) => void;
    toggleDrawingEraser: () => void;
    changeDrawingColor: (color: DrawingColorToken) => void;
  };
  selection: {
    selectingArtboards: boolean;
    groupFrames: SceneFrame[];
    artboardSelection: Pick<ReturnType<typeof useArtboardSelection>, "replace">;
    clearCanvasSelection: () => void;
  };
  workbenchRoot: RefObject<HTMLDivElement | null>;
  dismissComment: () => void;
  clearDetachedCommentTarget: () => void;
  changeMode: (mode: ReturnType<typeof useWorkbench>["mode"], openPanel?: boolean) => void;
  exitCommentMode: () => void;
  toggleCommentPlacement: () => void;
  toggleMoveTool: () => void;
  setAnnotationTool: Dispatch<SetStateAction<AnnotationValue["kind"] | null>>;
  fitAll: () => void;
  setCamera: ReturnType<typeof useProject>["setCamera"];
}

export function handleWorkbenchKey(event: WorkbenchKeyEvent, {
  visible, fullscreen, playMode, client, editor, annotations, approvals, commands, placement,
  drawing: { pencilMode, pencilComposerOpen, drawingCount, drawingRedoCount, drawingGestureActive, drawingText,
    dispatchDrawing, closeDrawingComposer, exitPencilMode, confirmDrawing, selectDrawingTool, toggleDrawingEraser,
    changeDrawingColor },
  selection: { selectingArtboards, groupFrames, artboardSelection, clearCanvasSelection },
  workbenchRoot, dismissComment, clearDetachedCommentTarget, changeMode, exitCommentMode, toggleCommentPlacement,
  toggleMoveTool, setAnnotationTool, fitAll, setCamera,
}: WorkbenchKeyboard) {
  if (!visible || fullscreen || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;

  const target = event.composedPath()[0] ?? event.target;
  const typing = isTypingTarget(target);
  const historyAction = typing ? null : historyShortcut(event);
  if (pencilMode && historyAction) {
    event.preventDefault();
    event.stopPropagation();
    if (!pencilComposerOpen) dispatchDrawing({ type: historyAction });
    return;
  }

  if (document.querySelector("dialog[open], [data-modal-id]")) return;

  if (event.key === "Escape") {
    if (event.repeat) return;
    const popover = openNativePopover();
    if (popover) {
      // A forwarded preview key has no browser light-dismiss action.
      if (!event.isTrusted) popover.hidePopover();
      return;
    }
    event.preventDefault();
    if (placement.ghost) {
      placement.cancelGhost();
      return;
    }
    if (pencilComposerOpen) {
      closeDrawingComposer();
      return;
    }
    if (pencilMode) {
      if (drawingText.label) drawingText.select(null);
      if (!drawingCount && !drawingRedoCount && !drawingGestureActive) exitPencilMode();
      return;
    }
    if (annotations.editing) {
      annotations.cancel();
      return;
    }
    if (editor.mode === "comment" || editor.threadId) {
      const root = workbenchRoot.current;
      const closingThread = Boolean(editor.threadId && !root?.querySelector("[data-region-gesture]"));
      const focus = root?.ownerDocument.activeElement;
      if (focus?.closest("[data-comment-portal]") || focus?.matches(".region-overlay, .comment-pin")) {
        const keepPins = editor.mode === "comment" && !editor.panMode && !editor.regionMode;
        const pin = closingThread && keepPins ? root?.querySelector<HTMLElement>(".comment-pin.open.selected") : null;
        (pin ?? root?.querySelector<HTMLElement>("[data-comment-tool]"))?.focus({ preventScroll: true });
      }
      if (closingThread) dismissComment();
      else exitCommentMode();
      return;
    }
    if (approvals.open) {
      approvals.close();
      return;
    }
    if (editor.sidebarOpen) editor.setSidebarOpen(false);
    if (editor.mode === "view") changeMode("inspect", false);
    setAnnotationTool(null);
    clearDetachedCommentTarget();
    editor.setInspectorOpen(false);
    clearCanvasSelection();
    return;
  }

  if (typing) return;

  const inOverlay = target instanceof Element && target.closest("[role='dialog'], [data-canvas-overlay]");
  const mod = event.metaKey || event.ctrlKey;
  if (selectingArtboards && mod && !event.altKey && !event.shiftKey && (event.code === 'KeyA' || event.key.toLowerCase() === 'a') &&
      target instanceof Element && target.closest('.workspace') && !inOverlay && !document.querySelector('[role="menu"]')) {
    event.preventDefault();
    artboardSelection.replace(new Set(editor.scene.frames.map(frame => frame.artboard.id)));
    return;
  }
  const guarded = Boolean(inOverlay) || playMode || pencilMode || editor.mode !== "inspect" || Boolean(editor.node || editor.target ||
    pencilComposerOpen || annotations.editing || placement.ghost ||
    document.querySelector("[role='menu'], :popover-open:not([inert], [role='tooltip']), .comment-composer"));
  if (!guarded && !event.repeat && historyAction && commands.replay(historyAction)) {
    event.preventDefault();
    return;
  }
  if (!guarded && !event.repeat && !event.altKey && !event.shiftKey) {
    if ((event.key === 'Delete' || event.key === 'Backspace') && !mod && groupFrames.length > 1 && commands.group.canDelete) {
      event.preventDefault();
      void commands.group.remove(groupFrames.map(frame => frame.artboard.id));
      return;
    }
    if (event.key === "Delete" && !event.ctrlKey && !event.metaKey && editor.artboard && commands.canDelete) {
      event.preventDefault();
      void commands.remove(editor.artboard);
      return;
    }
  }

  if (!playMode && !event.repeat && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
    event.code === "KeyM" && client.can("design_set_artboard_appearance")) {
    toggleMoveTool();
    event.preventDefault();
    return;
  }

  if (!playMode && mod && !event.altKey && !event.shiftKey && !inOverlay) {
    const modKey = event.key.toLowerCase();
    if (!guarded && groupFrames.length > 1 && (modKey === 'c' || modKey === 'с') && !window.getSelection()?.toString()) {
      event.preventDefault();
      placement.copyGroup(groupFrames);
      return;
    }
    if (!guarded && groupFrames.length > 1 && (modKey === 'd' || modKey === 'в') && commands.group.canClone && !event.repeat) {
      event.preventDefault();
      placement.startCloneGroup(groupFrames);
      return;
    }
    if ((modKey === "c" || modKey === "с") && editor.artboard && !window.getSelection()?.toString()) {
      event.preventDefault();
      placement.copyArtboard(editor.artboard);
      return;
    }
    if ((modKey === "v" || modKey === "м") && placement.canDuplicate && placement.hasClipboard()) {
      if (document.querySelector("[data-review-composer]")) return;
      event.preventDefault();
      void placement.pasteArtboard();
      return;
    }
    if ((modKey === "d" || modKey === "в") && editor.artboard && placement.canDuplicate) {
      event.preventDefault();
      void placement.duplicateNearby(editor.artboard);
      return;
    }
    if (modKey === "0") {
      event.preventDefault();
      setCamera((prev) => ({ ...prev, zoom: 1 }));
      return;
    }
    return;
  }

  if (event.metaKey || event.ctrlKey || event.altKey) return;

  if (event.key === "Enter" && pencilMode && !pencilComposerOpen && drawingCount > 0) {
    if (target instanceof Element && target.closest(".editor-toolbar button")) return;
    event.preventDefault();
    confirmDrawing();
    return;
  }

  if (playMode) return;

  if (!inOverlay && !pencilMode && event.shiftKey && (event.code === "Digit1" || event.key === "!")) {
    event.preventDefault();
    fitAll();
    return;
  }

  const key = event.key.toLowerCase();
  if (pencilMode && !pencilComposerOpen) {
    if ((event.key === "Delete" || event.key === "Backspace") && drawingText.label) {
      event.preventDefault();
      drawingText.remove();
      return;
    }
    if (key === "t" || key === "е") {
      event.preventDefault();
      selectDrawingTool("text");
      return;
    }
    if (key === "e" || key === "у") {
      event.preventDefault();
      toggleDrawingEraser();
      return;
    }
    const swatchIdx = Number(key) - 1;
    const swatch = swatchIdx >= 0 && swatchIdx < DRAWING_COLORS.length ? DRAWING_COLORS[swatchIdx] : undefined;
    if (swatch) {
      event.preventDefault();
      changeDrawingColor(swatch.token);
      return;
    }
  }

  if (key === "v" || key === "м") {
    event.preventDefault();
    changeMode("inspect");
  } else if (key === "h" || key === "р") {
    event.preventDefault();
    setAnnotationTool(null);
    exitPencilMode();
    editor.setPanMode(!editor.panMode);
    editor.setRegionMode(false);
  } else if ((key === "t" || key === "е") && !annotations.readOnly && editor.selectedPageId && !annotations.busy) {
    event.preventDefault();
    exitPencilMode();
    setAnnotationTool((curr) => (curr === "text" ? null : "text"));
  } else if ((key === "n" || key === "т") && !annotations.readOnly && editor.selectedPageId && !annotations.busy) {
    event.preventDefault();
    exitPencilMode();
    setAnnotationTool((curr) => (curr === "note" ? null : "note"));
  } else if ((key === "c" || key === "с") && client.can("design_create_comment") && hasProjectPermission(client, "comments.write")) {
    event.preventDefault();
    toggleCommentPlacement();
  } else if ((key === "p" || key === "з") && client.can("design_create_comment") && hasProjectPermission(client, "drawing.annotate")) {
    event.preventDefault();
    selectDrawingTool("freehand");
  } else if (key === "f" || key === "а") {
    event.preventDefault();
    setAnnotationTool(null);
    exitPencilMode();
    placement.cancelGhost();
    clearDetachedCommentTarget();
    editor.setRegionMode(!editor.regionMode);
    editor.setPanMode(false);
    editor.setMode("comment");
    editor.closeComment();
  } else if ((key === "a" || key === "ф") && placement.canCreate) {
    event.preventDefault();
    setAnnotationTool(null);
    exitPencilMode();
    clearDetachedCommentTarget();
    editor.setPanMode(false);
    editor.setRegionMode(false);
    editor.setMode("inspect");
    editor.closeComment();
    if (placement.ghost?.kind === "create") placement.cancelGhost();
    else placement.startCreateArtboard();
  }
}

export function useWorkbenchKeyboard(options: WorkbenchKeyboard) {
  const keyDown = useEffectEvent((event: KeyboardEvent) => handleWorkbenchKey(event, options));
  useEffect(() => {
    document.addEventListener("keydown", keyDown);
    return () => document.removeEventListener("keydown", keyDown);
  }, []);
}
