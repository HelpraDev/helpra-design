import { useEffect, useRef } from "react";
import { RegionSelector } from "./RegionSelector.js";
import { Icon } from "./primitives.js";
import type { PreviewProps } from "./previewProps.js";
import { usePreviewChannel } from "./usePreviewChannel.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { publicSandbox } from "./publicSandbox.js";

export type { PreviewContext, SelectRequest } from "./previewProps.js";

export function Preview(props: PreviewProps) {
  const { language, t } = useWorkbenchLanguage();
  const { record, title, active, mode, regionMode, viewport = record.viewport } = props;
  const ref = useRef<HTMLIFrameElement>(null);
  const channel = usePreviewChannel(props, ref);
  const sketch = publicSandbox && Boolean(record.previewUrl && new URL(record.previewUrl).searchParams.get("view") === "sketch");
  useEffect(() => {
    if (!sketch || !channel.ready) return;
    ref.current?.contentWindow?.postMessage({ type: "sandbox-sketch-language", language }, "*");
  }, [sketch, channel.ready, language]);
  return (
    <div
      className="preview-host"
      style={{ width: viewport.width, height: viewport.height }}
    >
      <iframe
        ref={ref}
        src={props.onReadiness ? record.previewUrl : undefined}
        aria-label={title}
        style={mode === "inspect" && record.emptySketch && !regionMode ? { pointerEvents: "none" } : undefined}
        tabIndex={mode === "comment" || regionMode ? -1 : undefined}
        width={viewport.width}
        height={viewport.height}
        sandbox={publicSandbox ? "allow-scripts allow-popups allow-popups-to-escape-sandbox" : "allow-scripts allow-same-origin"}
        referrerPolicy="no-referrer"
        onLoad={channel.reportLoad}
        onError={channel.reportError}
      />
      {!channel.ready && !props.hideLoading && (
        <div className="preview-loading">
          <Icon name="refresh" />
          <span>{t("loadingPreview")}</span>
        </div>
      )}
      {(mode === "comment" || (active && regionMode)) && (
        <RegionSelector
          key={record.renderId + mode}
          viewport={viewport}
          onGestureEscape={props.onGestureEscape}
          onPick={mode === "comment" ? (point) => {
            const pickId = crypto.randomUUID();
            const scroll = channel.scroll.current;
            channel.pendingPick.current = { id: pickId, scroll, point: { x: point.x + scroll.x, y: point.y + scroll.y } };
            channel.send({ type: "pick-comment", payload: { ...point, pickId } });
          } : undefined}
          onRegion={(rect, start) => {
            channel.pendingPick.current = null;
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
