import { useContext } from "react";
import { artboardPixelOffset, type Camera } from "./camera.js";
import type { CanvasScene } from "./scene.js";
import { formatDistance, projectFigure, spacingFigure } from "./spacingGeometry.js";
import { CanvasPixelGridContext } from "./useCanvasPixelGrid.js";
import type { LiveSpacing } from "./useLiveInspection.js";

/** Alt-hover distances drawn in workspace pixels above the live frame. */
export function SpacingOverlay({ spacing, scene, camera }: { spacing: LiveSpacing | null; scene: CanvasScene; camera: Camera }) {
  const pixelGrid = useContext(CanvasPixelGridContext);
  const frame = spacing && scene.frames.find(({ artboard }) => artboard.id === spacing.artboardId);
  if (!spacing || !frame) return null;
  const offset = artboardPixelOffset(camera, frame.position, pixelGrid);
  const position = { x: frame.position.x + offset.x, y: frame.position.y + offset.y };
  const figure = projectFigure(spacingFigure(spacing.measurement), { frame: position, scroll: spacing.scroll, camera });
  const box = (rect: typeof figure.selected, kind: string) => (
    <rect className={`spacing-box ${kind}`} x={rect.x + 0.5} y={rect.y + 0.5} width={Math.max(0, rect.width - 1)} height={Math.max(0, rect.height - 1)} />
  );
  return (
    <svg className="spacing-overlay" aria-hidden="true" data-canvas-overlay data-spacing-relation={spacing.measurement.relation}>
      {box(figure.hovered, "hovered")}
      {box(figure.selected, "selected")}
      {figure.guides.map((guide, index) => {
        const x = (guide.from.x + guide.to.x) / 2;
        const y = (guide.from.y + guide.to.y) / 2;
        const label = formatDistance(guide.value);
        const width = 10 + label.length * 7;
        return (
          <g key={index} className="spacing-guide" data-axis={guide.axis} data-value={guide.value}>
            <line x1={guide.from.x} y1={guide.from.y} x2={guide.to.x} y2={guide.to.y} />
            <rect className="spacing-label" x={x - width / 2} y={y - 9} width={width} height={18} rx={4} />
            <text x={x} y={y} dominantBaseline="central" textAnchor="middle">{label}</text>
          </g>
        );
      })}
    </svg>
  );
}
