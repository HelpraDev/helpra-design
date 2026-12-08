import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FlyToRequest } from "./canvasNavigation.js";
import type { TouchRecentInput } from "../contracts/recents.js";
import type { OpenProject } from "./models.js";
import type { WorkbenchEditor, WorkbenchProjectState } from "./workbenchTypes.js";

export function useWorkbenchCamera(state: Pick<WorkbenchProjectState, "openingCameraSettled" | "markOpeningCameraSettled">) {
  const [flyToRequest, setFlyToRequest] = useState<FlyToRequest | null>(null);
  const flyToSerial = useRef(0);
  const requestFlyTo = useCallback(
    (artboardId: string | null, instant = false, pin?: { x: number; y: number }) => {
      flyToSerial.current += 1;
      setFlyToRequest({
        artboardId,
        serial: flyToSerial.current,
        ...(instant ? { instant: true } : {}),
        ...(pin ? { pin } : {}),
      });
    },
    [],
  );
  const openingFlyToSerial = useRef<number | null>(null);
  const consumeFlyTo = useCallback((serial: number) => {
    setFlyToRequest((current) => (current?.serial === serial ? null : current));
    if (openingFlyToSerial.current === serial || !state.openingCameraSettled) {
      openingFlyToSerial.current = null;
      state.markOpeningCameraSettled();
    }
  }, [state.markOpeningCameraSettled, state.openingCameraSettled]);

  const cancelFlyTo = useCallback(() => setFlyToRequest(null), []);
  return { flyToRequest, requestFlyTo, consumeFlyTo, cancelFlyTo, flyToSerial, openingFlyToSerial };
}

export function useWorkbenchOpeningCamera(
  state: Pick<WorkbenchProjectState, "busy" | "openingCamera" | "topologyStatus">,
  threadArtboardId: WorkbenchEditor["threadArtboardId"],
  { flyToSerial, requestFlyTo, openingFlyToSerial }: ReturnType<typeof useWorkbenchCamera>,
) {
  const openingThread = useRef(new URLSearchParams(location.search).has("threadId"));
  const waitingForThread = flyToSerial.current === 0 && openingThread.current && state.busy && !threadArtboardId;
  useLayoutEffect(() => {
    if (flyToSerial.current > 0 || typeof state.openingCamera !== "object") return;
    if (waitingForThread) return;
    requestFlyTo(threadArtboardId ?? state.openingCamera.artboardId, true);
    openingFlyToSerial.current = flyToSerial.current;
  }, [threadArtboardId, requestFlyTo, waitingForThread, state.openingCamera]);

  return waitingForThread || (flyToSerial.current === 0 &&
    state.topologyStatus === "loading" && state.openingCamera === "pending");
}

export function useWorkbenchCanvasVisit({ visible, project, state, pageId, onVisit }: {
  visible: boolean;
  project: Pick<OpenProject, "workingCopyId">;
  state: Pick<WorkbenchProjectState, "selectedCanvasId" | "allPages">;
  pageId: WorkbenchEditor["selectedPageId"];
  onVisit: (input: TouchRecentInput) => void;
}) {
  const { selectedCanvasId, allPages } = state;
  const visitedPageId = allPages ? "*" : pageId;
  const { workingCopyId } = project;
  useEffect(() => {
    if (visible && selectedCanvasId) {
      onVisit({ kind: "canvas", workingCopyId, canvasId: selectedCanvasId, pageId: visitedPageId || undefined });
    }
  }, [onVisit, workingCopyId, selectedCanvasId, visitedPageId, visible]);
}
