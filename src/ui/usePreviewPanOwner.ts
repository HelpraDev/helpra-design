import { useEffect, useState } from "react";
import type { PreviewPan } from "../contracts/render.js";
import type { FrameRender } from "./canvas-render-state.js";

type PanHandler = (renderId: string, event: PreviewPan) => void;

/**
 * The one frame whose iframe captured a pan stays live until the gesture ends. A canvas
 * background pan owns no iframe, so it pins nothing.
 */
export function usePreviewPanOwner(
  input: { dragging: boolean; onPreviewPan: PanHandler; cancelPreviewPan: (renderId: string) => void },
  records: ReadonlyMap<string, FrameRender>,
) {
  const [owner, setOwner] = useState<string | null>(null);
  useEffect(() => {
    if (!input.dragging) setOwner(null);
  }, [input.dragging]);
  useEffect(() => {
    const clear = () => setOwner(null);
    window.addEventListener("blur", clear);
    return () => window.removeEventListener("blur", clear);
  }, []);
  const onPreviewPan: PanHandler = (renderId, event) => {
    if (event.phase === "start") setOwner((previous) => (input.dragging && previous ? previous : renderId));
    else if (event.phase === "end" || event.phase === "cancel")
      setOwner((previous) => (previous === renderId ? null : previous));
    input.onPreviewPan(renderId, event);
  };
  const cancelPreviewPan = (renderId: string) => {
    setOwner((previous) => (previous === renderId ? null : previous));
    input.cancelPreviewPan(renderId);
  };
  // Blur, capture loss and release end the camera drag even without a final bridge event.
  const renderId = input.dragging ? owner : null;
  let artboardId: string | undefined;
  if (renderId)
    for (const frame of records.values())
      if (frame.record?.renderId === renderId) artboardId = frame.record.artboardId;
  return { onPreviewPan, cancelPreviewPan, artboardId };
}
