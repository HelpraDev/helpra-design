import { createContext, useContext, useRef } from "react";
import { Button } from "@helpra/ui/primitives";
import { Brand } from "./Brand.js";
import { Empty } from "./primitives.js";
import type { TopologyStatus } from "./useProjectTopology.js";
import { localized } from "./localizedCopy.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";
import { useCanvasSurface } from "./external/canvas-surface.js";
import { useCanvasOpening } from "./CanvasOpening.js";
import { useStartupOpening } from "./StartupSplash.js";
import { useCanvasStatusLayout } from "./canvasStatusLayout.js";

export const CanvasTopologyStatus = createContext<TopologyStatus>("loading");

export function CanvasEmptyState() {
  const status = useContext(CanvasTopologyStatus);
  return status === "ready" ? <EmptyCanvasStatus /> : null;
}

function EmptyCanvasStatus() {
  const ref = useRef<HTMLDivElement>(null);
  useCanvasStatusLayout(ref);
  return <div ref={ref} className="canvas-empty-status">
    <Empty variant="screen" title={localized("На холсте пока нет макетов")}>
      {localized("В выбранном холсте или странице нет макетов для просмотра.")}
    </Empty>
  </div>;
}

export function CanvasLoading({ startedAt, onBack }: { startedAt?: number; onBack?: () => void } = {}) {
  const { t } = useWorkbenchLanguage();
  const surface = useCanvasSurface();
  const startup = useStartupOpening();
  useCanvasOpening(null, true, surface.visible, { startedAt: startedAt ?? surface.loadingStartedAt });
  if (startup) return null;
  return <main className="canvas-loading" tabIndex={-1} data-editor-route-focus="loading">
    <header className="canvas-loading-header" data-page-header="" data-header-line="always">
      {onBack ? <Button variant="ghost" size="sm" type="button" className="brand-link" onClick={onBack}
        aria-label={t("dsBackToHome")}><Brand compact /></Button> : <Brand compact />}
    </header>
    <div className="helpra-visually-hidden" role="status">{t("openingCanvas")}</div>
  </main>;
}
