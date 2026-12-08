import { useEffect, useState } from "react";
import type { PreviewProps } from "./previewProps.js";

type PanHandler = PreviewProps["onPan"];

/**
 * The one frame whose iframe captured a pan stays live until the gesture ends. A canvas
 * background pan owns no iframe, so it pins nothing.
 */
export function usePreviewPanOwner(
  input: { dragging: boolean; onPreviewPan: PanHandler; cancelPreviewPan: (renderId: string) => void },
) {
  const [owner, setOwner] = useState<{ artboardId: string; renderId: string } | null>(null);
  useEffect(() => {
    if (!input.dragging) setOwner(null);
  }, [input.dragging]);
  useEffect(() => {
    const clear = () => setOwner(null);
    window.addEventListener("blur", clear);
    return () => window.removeEventListener("blur", clear);
  }, []);
  const onPreviewPan = (artboardId: string, ...pan: Parameters<PanHandler>) => {
    const [renderId, event] = pan;
    if (event.phase === "start") setOwner((previous) => (input.dragging && previous ? previous : { artboardId, renderId }));
    else if (event.phase === "end" || event.phase === "cancel")
      setOwner((previous) => (previous?.renderId === renderId ? null : previous));
    input.onPreviewPan(...pan);
  };
  const cancelPreviewPan = (renderId: string) => {
    setOwner((previous) => (previous?.renderId === renderId ? null : previous));
    input.cancelPreviewPan(renderId);
  };
  // Blur, capture loss and release end the camera drag even without a final bridge event.
  return { onPreviewPan, cancelPreviewPan, artboardId: input.dragging ? owner?.artboardId : undefined };
}
