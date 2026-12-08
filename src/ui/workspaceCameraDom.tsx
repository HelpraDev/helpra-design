import { useLayoutEffect, type ComponentProps, type RefObject } from "react";
import type { Rect } from "../contracts/common.js";
import { artboardPositionStyle, dotGridStyle, type Camera, type CanvasPixelGrid } from "./camera.js";
import { useCameraValue, useCameraZoom, type CameraStore } from "./cameraStore.js";
import type { CanvasScene, SceneFrame } from "./scene.js";
import { SpacingOverlay } from "./SpacingOverlay.js";
import { CanvasSelectionOutline } from "./CanvasSelectionOutline.js";
import { ArtboardDragGuides } from "./ArtboardDragGuides.js";
import { GhostPlacementOverlay } from "./GhostPlacementOverlay.js";
import { ZoomControls } from "./ZoomControls.js";
import type { LiveSpacing } from "./useLiveInspection.js";
import type { GhostPlacementState } from "./canvasPlacementOps.js";
import type { SmartSnapResult } from "./smartGuides.js";

export function canvasSpaceCameraStyle(camera: Camera) {
  const labelScale = 1 / Math.min(camera.zoom, 1);
  return {
    transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.zoom})`,
    "--inverse-zoom": 1 / camera.zoom,
    "--label-scale": labelScale,
    "--approval-glyph-size": `${Math.round(13 * labelScale)}px`,
  } as React.CSSProperties;
}

export function applyCameraToWorkspaceDom(
  surface: HTMLDivElement | null,
  canvasSpace: HTMLDivElement | null,
  artboardElements: ReadonlyMap<string, HTMLElement>,
  frames: readonly SceneFrame[],
  camera: Camera,
  pixelGrid: CanvasPixelGrid,
  showDotGrid: boolean,
): void {
  const labelScale = 1 / Math.min(camera.zoom, 1);
  if (surface) {
    const overview = String(camera.zoom < 0.5);
    if (surface.dataset.overview !== overview) surface.dataset.overview = overview;
    if (showDotGrid) {
      const grid = dotGridStyle(camera);
      surface.style.backgroundSize = grid.backgroundSize;
      surface.style.backgroundPosition = grid.backgroundPosition;
    } else if (surface.style.backgroundSize || surface.style.backgroundPosition) {
      surface.style.backgroundSize = "";
      surface.style.backgroundPosition = "";
    }
  }
  if (canvasSpace) {
    canvasSpace.style.transform = `translate(${camera.x}px, ${camera.y}px) scale(${camera.zoom})`;
    canvasSpace.style.setProperty("--inverse-zoom", String(1 / camera.zoom));
    canvasSpace.style.setProperty("--label-scale", String(labelScale));
    canvasSpace.style.setProperty("--approval-glyph-size", `${Math.round(13 * labelScale)}px`);
  }
  const zoomMin = Math.min(camera.zoom, 1);
  for (const frame of frames) {
    const el = artboardElements.get(frame.artboard.id);
    if (!el) continue;
    const pos = artboardPositionStyle(frame.position, camera, pixelGrid);
    const nextTransform = pos.transform ?? "";
    if (el.style.transform !== nextTransform) el.style.transform = nextTransform;
    const width = frame.artboard.viewport.width;
    const labelWidth = width * zoomMin;
    const isReference = Boolean(frame.artboard.reference?.enabled);
    const tinyWidth = isReference ? 160 : 80;
    const compact = String(labelWidth < 220);
    if (el.dataset.compact !== compact) el.dataset.compact = compact;
    const tiny = String(width * camera.zoom < tinyWidth);
    if (el.dataset.tiny !== tiny) el.dataset.tiny = tiny;
    if (isReference) {
      const refScale = width / Math.max(60, labelWidth);
      el.style.setProperty("--artboard-label-scale", String(refScale));
      el.style.setProperty("--artboard-glyph-size", `${Math.round(13 * refScale)}px`);
    }
  }
}

export function useImperativeWorkspaceCamera(
  cameraStore: CameraStore,
  surface: RefObject<HTMLDivElement | null>,
  canvasSpace: RefObject<HTMLDivElement | null>,
  artboardElements: RefObject<Map<string, HTMLElement>>,
  frames: readonly SceneFrame[],
  pixelGrid: CanvasPixelGrid,
  showDotGrid: boolean,
): void {
  useLayoutEffect(() => {
    const apply = () => {
      applyCameraToWorkspaceDom(
        surface.current,
        canvasSpace.current,
        artboardElements.current,
        frames,
        cameraStore.get(),
        pixelGrid,
        showDotGrid,
      );
    };
    apply();
    return cameraStore.subscribe(apply);
  }, [cameraStore, surface, canvasSpace, artboardElements, frames, pixelGrid, showDotGrid]);
}

export function CameraZoomControls({
  cameraStore,
  ...props
}: Omit<ComponentProps<typeof ZoomControls>, "zoom"> & { cameraStore: CameraStore }) {
  const zoom = useCameraZoom(cameraStore);
  return <ZoomControls {...props} zoom={zoom} />;
}

export function CameraSpacingOverlay({
  cameraStore,
  spacing,
  scene,
}: {
  cameraStore: CameraStore;
  spacing: LiveSpacing;
  scene: CanvasScene;
}) {
  const camera = useCameraValue(cameraStore);
  return <SpacingOverlay spacing={spacing} scene={scene} camera={camera} />;
}

export function CameraSelectionOutline({
  cameraStore,
  bounds,
  count,
  marquee,
}: {
  cameraStore: CameraStore;
  bounds: Rect;
  count: number;
  marquee: boolean;
}) {
  const zoom = useCameraZoom(cameraStore);
  return <CanvasSelectionOutline bounds={bounds} zoom={zoom} count={count} marquee={marquee} />;
}

export function CameraArtboardDragGuides({
  cameraStore,
  guides,
}: {
  cameraStore: CameraStore;
  guides: ComponentProps<typeof ArtboardDragGuides>["guides"];
}) {
  const zoom = useCameraZoom(cameraStore);
  return <ArtboardDragGuides guides={guides} zoom={zoom} />;
}

export function WorkspaceGroupLabels({
  groups,
  visible,
}: {
  groups: CanvasScene["groups"];
  visible: boolean;
}) {
  if (!visible) return null;
  return (
    <>
      {groups.map(
        (group) =>
          group.bounds && (
            <div
              key={group.page.id}
              className="scene-group-label"
              data-group-id={group.page.id}
              style={{
                left: group.bounds.x,
                top: `calc(${group.bounds.y}px - 54px * var(--label-scale, 1))`,
                fontSize: "calc(12px * var(--label-scale, 1))",
              }}
            >
              {group.page.name}
            </div>
          ),
      )}
    </>
  );
}

export function CameraGhostPlacementOverlay({
  cameraStore,
  smartGuides,
  ghostPlacement,
}: {
  cameraStore: CameraStore;
  smartGuides?: SmartSnapResult | null;
  ghostPlacement?: GhostPlacementState | null;
}) {
  const zoom = useCameraZoom(cameraStore);
  const labelScale = 1 / Math.min(zoom, 1);
  return (
    <GhostPlacementOverlay
      smartGuides={smartGuides}
      ghostPlacement={ghostPlacement}
      zoom={zoom}
      labelScale={labelScale}
    />
  );
}
