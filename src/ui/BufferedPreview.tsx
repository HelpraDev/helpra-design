import { memo, useCallback, useLayoutEffect, useRef, useState } from "react";
import { Preview } from "./Preview.js";
import { reducedMotionQuery } from "./motion.js";
import type { PreviewProps } from "./previewProps.js";
import type { RenderRecord } from "../contracts/render.js";
import type { PresentFrame } from "./canvas-render-state.js";
import { documentKey, previewCandidate, type PreviewRecovery } from "./buffered-preview-state.js";

type PresentedPreview = { record: RenderRecord; transition?: { from?: RenderRecord } };

export const BufferedPreview = memo(function BufferedPreview({ hold, onPresented, ...props }: PreviewProps & {
  hold: boolean;
  onPresented?: PresentFrame;
}) {
  const [presented, setPresented] = useState<PresentedPreview>();
  const [recovery, setRecovery] = useState<PreviewRecovery>();
  const scroll = useRef({ x: 0, y: 0 });
  const current = presented?.record;
  const next = previewCandidate(props.record, current, recovery, Boolean(presented?.transition), hold);
  const recovering = next?.recovery;
  const transition = recovering ? undefined : presented?.transition;
  const outgoing = transition?.from;
  const backdrop = !current ? "pending" : transition && !outgoing ? "revealing" : undefined;
  // Regular updates wait for the fade. Eviction recovery releases the outgoing
  // layer immediately so the replacement can stage with at most two documents.
  const candidate = next?.record;
  const stageRecovery = useCallback((previous: RenderRecord, record: RenderRecord) => setRecovery(pending => {
    if (pending?.record === previous) return { previous: pending.previous, record };
    if (pending && pending.previous === current && previous !== current) return pending;
    return { previous, record };
  }), [current]);
  const finish = useCallback(() => setPresented(value => value?.transition === transition && value
    ? { record: value.record } : value), [transition]);
  useLayoutEffect(() => {
    if (!transition) return;
    const preference = matchMedia(reducedMotionQuery);
    const update = () => { if (preference.matches) finish(); };
    preference.addEventListener("change", update);
    update();
    return () => preference.removeEventListener("change", update);
  }, [transition, finish]);

  return <div className="preview-stack" data-preview-backdrop={backdrop} data-cross-fade={outgoing ? "" : undefined}>
    {outgoing && <Preview key={documentKey(outgoing)} {...props} record={outgoing} layer="outgoing" active={false}
      onRecoveredRender={undefined} />}
    {current && <Preview key={documentKey(current)} {...props} record={current} layer="current"
      onRecoveredRender={stageRecovery}
      onRevealFinished={transition ? finish : undefined}
      onFrameState={context => {
        scroll.current = context.scroll;
        props.onFrameState?.(context);
      }} />}
    {candidate && <Preview key={documentKey(candidate)} {...props} record={candidate}
      layer={current ? "staging" : "pending"} active={props.active && !current}
      holdReveal={next?.holdReveal}
      onRecoveredRender={stageRecovery}
      onDocumentReady={context => {
        if (onPresented?.(current, candidate, recovering?.previous) === false) return;
        const { x, y } = scroll.current;
        if (current && (x || y)) {
          context.revealCommentPoint?.({ x: x + candidate.viewport.width / 2, y: y + candidate.viewport.height / 2 });
        }
        setRecovery(undefined);
        const fade = !recovering && !matchMedia(reducedMotionQuery).matches;
        setPresented({ record: candidate, transition: fade ? { from: current } : undefined });
      }} />}
  </div>;
});
