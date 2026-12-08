import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { Camera } from "./models.js";
import type { CameraStore } from "./cameraStore.js";
import type { FlyToRequest } from "./canvasNavigation.js";
import { frameBounds, type SceneFrame } from "./scene.js";
import { cameraForArtboardCenter, cameraForPointCenter } from "./canvasFit.js";
import { animateCameraFlight } from "./cameraAnimation.js";

export function useCameraFlight({
  surface,
  frames,
  cameraStore,
  setCamera,
  flyToRequest,
  onFlyToConsumed,
}: {
  surface: RefObject<HTMLDivElement | null>;
  frames: readonly SceneFrame[];
  cameraStore: CameraStore;
  setCamera: Dispatch<SetStateAction<Camera>>;
  flyToRequest?: FlyToRequest | null;
  onFlyToConsumed?: (serial: number) => void;
}) {
  const cancelFlightRef = useRef<(() => void) | null>(null);
  const consumedFlightRef = useRef<number | null>(null);

  const cancelFlight = useCallback(() => {
    cancelFlightRef.current?.();
    cancelFlightRef.current = null;
  }, []);

  useEffect(() => cancelFlight, [cancelFlight]);

  useLayoutEffect(() => {
    const element = surface.current;
    if (!flyToRequest || !element || consumedFlightRef.current === flyToRequest.serial) return;
    if (flyToRequest.artboardId === null) {
      consumedFlightRef.current = flyToRequest.serial;
      onFlyToConsumed?.(flyToRequest.serial);
      cancelFlight();
      setCamera(current => ({ ...current, x: 0, y: 0 }));
      return;
    }
    const targetFrame = frames.find((frame) => frame.artboard.id === flyToRequest.artboardId);
    if (!targetFrame) return;
    const bounds = frameBounds(targetFrame);
    const currentCamera = cameraStore.get();
    const goal = flyToRequest.pin
      ? cameraForPointCenter(
          element,
          { x: targetFrame.position.x + flyToRequest.pin.x, y: targetFrame.position.y + flyToRequest.pin.y },
          bounds,
          currentCamera.zoom,
        )
      : cameraForArtboardCenter(element, bounds);
    if (!goal) return;
    consumedFlightRef.current = flyToRequest.serial;
    onFlyToConsumed?.(flyToRequest.serial);
    cancelFlight();
    if (flyToRequest.instant) {
      setCamera(goal.camera);
      return;
    }
    cancelFlightRef.current = animateCameraFlight({
      from: currentCamera,
      to: goal.camera,
      viewportCenter: goal.viewportCenter,
      onFrame: setCamera,
      onDone: () => {
        cancelFlightRef.current = null;
      },
    });
  }, [cameraStore, cancelFlight, flyToRequest, frames, onFlyToConsumed, setCamera, surface]);

  return cancelFlight;
}
