import { memo } from "react";
import { FloatingPill } from "@helpra/ui/primitives";
import { localized } from "./localizedCopy.js";
import type { PreviewMode } from "../contracts/render.js";
import { Button, Icon } from "./primitives.js";
import { usePopover } from "./usePopover.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

interface Props {
  zoom: number;
  mode: PreviewMode;
  onMode: (mode: PreviewMode) => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onZoomTo: (zoom: number) => void;
  onFitAll: () => void;
  onFitFrame: () => void;
  hasFrames: boolean;
  hasSelected: boolean;
  settingsOpen: boolean;
  onSettings: () => void;
  showDotGrid?: boolean;
  onToggleDotGrid?: () => void;
}
export const ZoomControls = memo(function ZoomControls(props: Props) {
  const { t } = useWorkbenchLanguage();
  const menu = usePopover();
  const playing = props.mode === "view";
  const percent =
    props.zoom < 0.1
      ? (props.zoom * 100).toFixed(1)
      : Math.round(props.zoom * 100);
  const act = (action: () => void) => () => {
    menu.close();
    action();
  };
  return (
    <FloatingPill surface="float" elevation="lift" className="zoom-control" aria-label={localized("Масштаб рабочей поверхности")}>
      <Button
        variant="ghost"
        icon="play"
        aria-label={t("playModeLabel")}
        data-tooltip={t("playModeLabel")}
        aria-pressed={playing}
        className={playing ? "tool-active" : ""}
        onClick={() => props.onMode(playing ? "inspect" : "view")}
      />
      <div className="zoom-design-actions" inert={playing || undefined}>
        <Button
          variant="ghost"
          icon="settings"
          aria-label={t("propertiesTitle")}
          data-tooltip={t("propertiesTitle")}
          aria-pressed={props.settingsOpen}
          className={props.settingsOpen ? 'zoom-properties-toggle tool-active' : 'zoom-properties-toggle'}
          onClick={props.onSettings}
        />
        {props.onToggleDotGrid && (
          <Button
            variant="ghost"
            icon="dotGrid"
            aria-label={t("dotGridToggle")}
            data-tooltip={t("dotGridToggle")}
            data-testid="toggle-dot-grid"
            aria-pressed={Boolean(props.showDotGrid)}
            className={`canvas-grid-toggle${props.showDotGrid ? " tool-active" : ""}`}
            onClick={props.onToggleDotGrid}
          />
        )}
      </div>
      <span className="zoom-readout" aria-live="polite">
        <Button {...menu.trigger} variant="ghost" aria-label={t("zoomLabel")}>
          <span>{percent}%</span>
          <span className="chooser-chevron">
            <Icon name="arrow" size={10} />
          </span>
        </Button>
      </span>
      <div
        {...menu.panel}
        className="popover-panel zoom-menu"
        aria-label={t("zoomLabel")}
      >
        <div className="zoom-stepper">
          <Button
            variant="ghost"
            icon="minus"
            aria-label={localized("Уменьшить масштаб")}
            onClick={props.onZoomOut}
          />
          <span>{percent}%</span>
          <Button
            variant="ghost"
            icon="plus"
            aria-label={localized("Увеличить масштаб")}
            onClick={props.onZoomIn}
          />
        </div>
        <hr />
        <div className="zoom-presets">
          {[0.25, 0.45, 0.75, 1].map((zoom) => (
            <Button
              key={zoom}
              variant="ghost"
              className={Math.round(props.zoom * 100) === Math.round(zoom * 100) ? "tool-active" : ""}
              onClick={act(() => props.onZoomTo(zoom))}
            >
              {Math.round(zoom * 100)}%
            </Button>
          ))}
        </div>
        <hr />
        <Button
          variant="ghost"
          icon="layers"
          disabled={!props.hasFrames}
          onClick={act(props.onFitAll)}
        >
          {t("fitScreen")}
        </Button>
        <Button
          variant="ghost"
          icon="focus"
          disabled={!props.hasSelected}
          onClick={act(props.onFitFrame)}
        >
          {t("fitArtboard")}
        </Button>
      </div>
    </FloatingPill>
  );
});
