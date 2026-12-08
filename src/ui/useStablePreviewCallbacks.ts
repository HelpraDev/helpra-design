import { useCallback, useMemo, useRef, type RefObject } from "react";
import type { Rect } from "../contracts/common.js";
import type { PreviewMarquee, PreviewWheel } from "../contracts/render.js";
import type { PreviewProps } from "./previewProps.js";
import type { SceneFrame } from "./scene.js";
import { buildPreviewTransitionRules } from "./transitions/transitionUtils.js";
import type { WorkspaceProps } from "./workspace.types.js";

interface StablePreviewInput {
  frames: readonly SceneFrame[];
  surface: RefObject<HTMLDivElement | null>;
  settingsOpen: boolean;
  live: WorkspaceProps["live"];
  transitions: WorkspaceProps["transitions"];
  artboardSelection: WorkspaceProps["artboardSelection"];
  panning: boolean;
  onNode: WorkspaceProps["onNode"];
  onRegion: WorkspaceProps["onRegion"];
  onSettingsToggle: WorkspaceProps["onSettingsToggle"];
  toggleSelection: (id: string) => void;
  handleUserCameraAction: () => void;
  dismissApproval: () => void;
  closeContextMenu?: () => void;
  onPreviewPan: (artboardId: string, ...pan: Parameters<PreviewProps["onPan"]>) => void;
  cancelPreviewPan: (renderId: string) => void;
  onPreviewWheel: (event: PreviewWheel, point: { x: number; y: number }, channelId: string, onAccepted: () => void) => void;
  fromPreviewMarquee: (
    surface: HTMLDivElement,
    renderId: string,
    event: PreviewMarquee,
    point: { x: number; y: number },
  ) => boolean;
  cancelPreviewMarquee: (renderId: string) => void;
  zoomIn: () => void;
  zoomOut: () => void;
  zoomTo: (value: number) => void;
  fit: (boundsAtZoom: (zoom: number) => Rect | null) => void;
  boundsAtZoom: () => Rect | null;
  selectedBounds: Rect | null;
}

/**
 * Keeps per-frame preview callbacks and derived objects referentially stable across
 * high-frequency camera pan/zoom updates so memoized preview iframes skip re-renders.
 */
export function useStablePreviewCallbacks(input: StablePreviewInput) {
  const latest = useRef(input);
  latest.current = input;

  const onSelect = useCallback<WorkspaceProps["onNode"]>(
    (node, ctx) => latest.current.onNode(node, ctx),
    [],
  );
  const onRegion = useCallback<WorkspaceProps["onRegion"]>(
    (rect, ctx) => latest.current.onRegion(rect, ctx),
    [],
  );
  const onMarquee = useCallback(
    (renderId: string, event: PreviewMarquee, point: { x: number; y: number }) => {
      const cur = latest.current;
      const surface = cur.surface.current;
      if (surface && cur.fromPreviewMarquee(surface, renderId, event, point)) {
        cur.handleUserCameraAction();
        cur.dismissApproval();
      }
    },
    [],
  );
  const onWheel = useCallback((event: PreviewWheel, point: { x: number; y: number }, channelId: string) => {
    const cur = latest.current;
    cur.onPreviewWheel(event, point, channelId, cur.handleUserCameraAction);
  }, []);
  const onPanCancel = useCallback((renderId: string) => {
    latest.current.cancelPreviewPan(renderId);
    latest.current.cancelPreviewMarquee(renderId);
  }, []);
  const onZoomIn = useCallback(() => {
    latest.current.handleUserCameraAction();
    latest.current.zoomIn();
  }, []);
  const onZoomOut = useCallback(() => {
    latest.current.handleUserCameraAction();
    latest.current.zoomOut();
  }, []);
  const onZoomTo = useCallback((value: number) => {
    latest.current.handleUserCameraAction();
    latest.current.zoomTo(value);
  }, []);
  const onFitAll = useCallback(() => {
    latest.current.handleUserCameraAction();
    latest.current.fit(() => latest.current.boundsAtZoom());
  }, []);
  const onFitFrame = useCallback(() => {
    latest.current.handleUserCameraAction();
    latest.current.fit(() => latest.current.selectedBounds);
  }, []);
  const onSettings = useCallback(() => latest.current.onSettingsToggle(), []);

  const perArtboard = useRef(
    new Map<
      string,
      {
        onPan: PreviewProps["onPan"];
        onCanvasSelection: (action: "toggle" | "all") => void;
      }
    >(),
  );

  const forArtboard = useCallback((artboardId: string) => {
    let cached = perArtboard.current.get(artboardId);
    if (!cached) {
      cached = {
        onPan: (renderId, event, origin) => {
          const cur = latest.current;
          if (event.phase === "start") cur.closeContextMenu?.();
          cur.handleUserCameraAction();
          cur.onPreviewPan(artboardId, renderId, event, origin);
        },
        onCanvasSelection: (action) => {
          const cur = latest.current;
          if (!cur.artboardSelection.enabled || cur.panning) return;
          if (action === "toggle") cur.toggleSelection(artboardId);
          else {
            cur.surface.current?.focus({ preventScroll: true });
            cur.artboardSelection.replace(new Set(cur.frames.map((frame) => frame.artboard.id)));
          }
        },
      };
      perArtboard.current.set(artboardId, cached);
    }
    return cached;
  }, []);

  const transitionRules = useMemo(() => {
    if (!input.transitions) return undefined;
    const map = new Map<string, ReturnType<typeof buildPreviewTransitionRules>>();
    for (const frame of input.frames) {
      map.set(
        frame.artboard.id,
        buildPreviewTransitionRules(
          frame.artboard,
          input.transitions.artboardNames,
          input.transitions.optimisticTransitions,
        ),
      );
    }
    return map;
  }, [input.frames, input.transitions?.artboardNames, input.transitions?.optimisticTransitions]);

  const liveSink = input.live?.sink;
  const liveHoverDomId = input.live?.state.hoverDomId;
  const liveForSelected = useMemo(
    () => (liveSink ? { sink: liveSink, stylesWanted: input.settingsOpen, hoverDomId: liveHoverDomId ?? null } : undefined),
    [liveSink, input.settingsOpen, liveHoverDomId],
  );
  const liveForInactive = useMemo(
    () => (liveSink ? { sink: liveSink, stylesWanted: false, hoverDomId: liveHoverDomId ?? null } : undefined),
    [liveSink, liveHoverDomId],
  );

  return {
    onSelect,
    onRegion,
    onMarquee,
    onWheel,
    onPanCancel,
    onZoomIn,
    onZoomOut,
    onZoomTo,
    onFitAll,
    onFitFrame,
    onSettings,
    forArtboard,
    transitionRules,
    liveSink,
    liveForSelected,
    liveForInactive,
  };
}
