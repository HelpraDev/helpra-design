import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Artboard } from "../contracts/project.js";
import type { RenderRecord } from "../contracts/render.js";
import { reconcileDisplayedFrame, type DisplayedFrame, type FramePresentation, type FrameRender, type PresentFrame } from "./canvas-render-state.js";
import { documentKey } from "./buffered-preview-state.js";

// Queue results may stage a document. Only a reveal updates the frame used for review and geometry.
export function useDisplayedFrames(scope: string, artboards: Artboard[], frames: Map<string, FrameRender>,
  expired: WeakSet<RenderRecord>) {
  const [presented, setPresented] = useState({ scope, frames: new Map<string, FramePresentation>() });
  const committed = useRef({ scope, presented });
  useLayoutEffect(() => { committed.current = { scope, presented }; }, [scope, presented]);
  const presentFrame = useCallback<PresentFrame>((previous, record, evicted) => {
    if (committed.current.scope !== scope) return false;
    const actual = committed.current.presented.frames.get(record.artboardId)?.record;
    if (previous && (!actual || documentKey(actual) !== documentKey(previous))) return false;
    if (evicted) expired.add(evicted);
    setPresented(value => {
      const frames = new Map(value.scope === scope ? value.frames : undefined);
      const prior = frames.get(record.artboardId);
      frames.set(record.artboardId, { record, recovered: Boolean(evicted || prior?.recovered && prior.record === record) });
      return { scope, frames };
    });
    return true;
  }, [scope, expired]);
  const displayed = useMemo(() => {
    const result = new Map<string, DisplayedFrame>(frames);
    for (const { id } of artboards) {
      const current = presented.scope === scope ? presented.frames.get(id) : undefined;
      const next = reconcileDisplayedFrame(current, frames.get(id), expired);
      if (next) result.set(id, next);
    }
    return result;
  }, [scope, artboards, frames, expired, presented]);
  return { displayed, presentFrame };
}
