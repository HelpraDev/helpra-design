import { useLayoutEffect, useRef, useState } from "react";
import type { WorkbenchProjectState } from "./workbenchTypes.js";

export function useWorkbenchFullscreen(state: Pick<WorkbenchProjectState, "topology" | "topologyStatus">) {
  const [fullscreenArtboardId, setFullscreenArtboardId] = useState<string | null>(null);
  const fullscreenOpener = useRef<HTMLElement | null>(null);
  const fullscreenArtboard = fullscreenArtboardId
    ? state.topology.artboards.find(({ value }) => value.id === fullscreenArtboardId)?.value
    : undefined;
  useLayoutEffect(() => {
    if (fullscreenArtboardId && !fullscreenArtboard && state.topologyStatus === "ready") {
      setFullscreenArtboardId(null);
    }
  }, [fullscreenArtboardId, fullscreenArtboard, state.topologyStatus]);

  useLayoutEffect(() => {
    if (fullscreenArtboard) return;
    fullscreenOpener.current?.focus({ preventScroll: true });
    fullscreenOpener.current = null;
  }, [fullscreenArtboard]);

  return { fullscreenArtboard, fullscreenArtboardId, setFullscreenArtboardId, fullscreenOpener };
}
