import type { GapBadge, GuideLine } from "./smartGuides.js";
import "./canvas-placement.css";

export function SmartGuidesOverlay({
  lines,
  gaps,
  zoom,
}: {
  lines: readonly GuideLine[];
  gaps: readonly GapBadge[];
  zoom: number;
}) {
  if (!lines.length && !gaps.length) return null;
  const inv = 1 / Math.max(0.15, zoom);

  return (
    <div className="smart-guides-overlay" data-testid="smart-guides-overlay" aria-hidden="true">
      {lines.map((line, index) =>
        line.axis === "x" ? (
          <div
            key={`x-${index}`}
            className="smart-guide-line vertical"
            data-guide-axis="x"
            style={{
              left: line.position,
              top: line.start,
              width: inv,
              height: Math.max(1, line.end - line.start),
            }}
          />
        ) : (
          <div
            key={`y-${index}`}
            className="smart-guide-line horizontal"
            data-guide-axis="y"
            style={{
              left: line.start,
              top: line.position,
              width: Math.max(1, line.end - line.start),
              height: inv,
            }}
          />
        ),
      )}
      {gaps.map((gap, index) => {
        const span = Math.max(1, gap.to - gap.from);
        if (gap.axis === "x") {
          return (
            <div
              key={`gx-${index}`}
              className="smart-gap-measure horizontal"
              data-gap-axis="x"
              style={{
                left: gap.from,
                top: gap.cross,
                width: span,
              }}
            >
              <span className="smart-gap-line" style={{ height: inv }} />
              <span className="smart-gap-badge" style={{ transform: `scale(${inv})` }}>
                {gap.distance} px
              </span>
            </div>
          );
        }
        return (
          <div
            key={`gy-${index}`}
            className="smart-gap-measure vertical"
            data-gap-axis="y"
            style={{
              left: gap.cross,
              top: gap.from,
              height: span,
            }}
          >
            <span className="smart-gap-line" style={{ width: inv }} />
            <span className="smart-gap-badge" style={{ transform: `scale(${inv})` }}>
              {gap.distance} px
            </span>
          </div>
        );
      })}
    </div>
  );
}
