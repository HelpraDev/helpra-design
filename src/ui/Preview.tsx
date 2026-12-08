import { browserUuid } from '../shared/browser-uuid.js';
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { RegionSelector } from "./RegionSelector.js";
import { Icon } from "./primitives.js";
import type { PreviewContext, PreviewProps } from "./previewProps.js";
import { usePreviewLease } from "./usePreviewLease.js";
import { usePreviewChannel } from "./usePreviewChannel.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { publicSandbox, sandboxFramePermissions } from "./publicSandbox.js";
import { isScopedPreview } from "../contracts/external-access.js";

export type { PreviewContext, SelectRequest } from "./previewProps.js";

export function Preview(props: PreviewProps) {
  const lease = usePreviewLease(props.record, () => props.onGrantExpired?.(props.record), props.onRecoveredRender);
  if (!lease.document) return null;
  return <LivePreview {...props} record={lease.document} recover={lease.verify}
    onNavigationFailure={lease.retryNavigation} onNavigationReady={lease.confirmOpen} />;
}

function LivePreview(props: PreviewProps & { recover: () => void }) {
  const { language, t } = useWorkbenchLanguage();
  const { record, title, active, mode, regionMode, layer, onDocumentReady, onRevealFinished, viewport = record.viewport } = props;
  const host = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLIFrameElement>(null);
  const [preparedContext, setPrepared] = useState<PreviewContext>();
  const prepared = preparedContext?.record.previewUrl === record.previewUrl ? preparedContext : undefined;
  const awaitingPaint = layer === "pending" || layer === "staging";
  const buffered = layer === "staging" || layer === "outgoing";
  const readyCallback = useRef(onDocumentReady);
  readyCallback.current = onDocumentReady;
  const channel = usePreviewChannel({
    ...props,
    onDocumentReady: awaitingPaint ? context => setPrepared(current =>
      current?.record.previewUrl === context.record.previewUrl ? current : context) : onDocumentReady,
    onFrameState: awaitingPaint || buffered ? undefined : props.onFrameState,
    ...(buffered && { live: undefined, treeWanted: false }),
  }, ref);
  useLayoutEffect(() => {
    if (!awaitingPaint || !prepared || props.holdReveal) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => readyCallback.current?.(prepared));
    });
    return () => cancelAnimationFrame(frame);
  }, [awaitingPaint, prepared, props.holdReveal]);
  useLayoutEffect(() => {
    if (layer === "current" && prepared) props.onFrameState?.(channel.context());
  }, [layer, prepared]);
  useLayoutEffect(() => {
    if (!onRevealFinished) return;
    const animation = host.current?.getAnimations().find(
      item => "animationName" in item && item.animationName === "artboard-preview-in",
    );
    if (!animation) { onRevealFinished(); return; }
    let mounted = true;
    // A hidden surface can cancel its CSS animation without dispatching animationend.
    const finish = () => { if (mounted) onRevealFinished(); };
    void animation.finished.then(finish, finish);
    return () => { mounted = false; };
  }, [onRevealFinished]);
  const demoView = publicSandbox && record.previewUrl && new URL(record.previewUrl).searchParams.get("view");
  useEffect(() => {
    if (!demoView || demoView === "empty" || !channel.ready) return;
    ref.current?.contentWindow?.postMessage({ type: "sandbox-preview-language", language }, "*");
  }, [demoView, channel.ready, language]);
  return (
    <div
      ref={host}
      className="preview-host"
      data-preview-layer={layer}
      data-preview-entering={onRevealFinished ? "" : undefined}
      inert={layer === "staging" || layer === "outgoing" || undefined}
      style={{ width: viewport.width, height: viewport.height }}
    >
      <iframe
        ref={ref}
        src={props.onReadiness ? record.previewUrl : undefined}
        aria-label={title}
        style={mode === "inspect" && record.emptySketch && !regionMode ? { pointerEvents: "none" } : undefined}
        tabIndex={mode === "comment" || regionMode || awaitingPaint ? -1 : undefined}
        width={viewport.width}
        height={viewport.height}
        sandbox={publicSandbox ? sandboxFramePermissions :
          record.previewUrl && isScopedPreview(record.previewUrl) ? "allow-scripts" : "allow-scripts allow-same-origin"}
        referrerPolicy="no-referrer"
        onLoad={channel.reportLoad}
        onError={() => { if (!props.onNavigationFailure?.()) { channel.reportError(); props.recover(); } }}
      />
      {(layer === "pending" || !layer && !channel.ready) && !props.hideLoading && (
        <div className="preview-loading">
          <Icon name="refresh" />
          <span>{t("loadingPreview")}</span>
        </div>
      )}
      {!buffered && (mode === "comment" || (active && regionMode)) && (
        <RegionSelector
          key={record.renderId + mode}
          artboardId={record.artboardId}
          viewport={viewport}
          onPick={mode === "comment" ? (point) => {
            const pickId = browserUuid();
            const scroll = channel.scroll.current;
            const commentPoint = { x: point.x + scroll.x, y: point.y + scroll.y };
            if (props.onSelect(null, { record, nodes: channel.tree.current, scroll, commentPoint, commentPick: { id: pickId, state: "pending" } }) === false) return;
            channel.requestPick({ id: pickId, scroll, point: commentPoint });
          } : undefined}
          onRegion={(rect, start) => {
            channel.clearPick();
            const scroll = channel.scroll.current;
            props.onRegion({ ...rect, x: rect.x + scroll.x, y: rect.y + scroll.y }, {
              record, nodes: channel.tree.current, scroll,
              commentPoint: { x: start.x + scroll.x, y: start.y + scroll.y },
            });
          }}
        />
      )}
    </div>
  );
}
