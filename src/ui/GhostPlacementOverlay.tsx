import { SmartGuidesOverlay } from "./SmartGuidesOverlay.js";
import type { GhostPlacementState } from "./canvasPlacementOps.js";
import type { SmartSnapResult } from "./smartGuides.js";

export function GhostPlacementOverlay({
  smartGuides,
  ghostPlacement,
  zoom,
  labelScale,
}: {
  smartGuides?: SmartSnapResult | null;
  ghostPlacement?: GhostPlacementState | null;
  zoom: number;
  labelScale: number;
}) {
  return (
    <>
      {smartGuides && (
        <SmartGuidesOverlay
          lines={smartGuides.lines}
          gaps={smartGuides.gaps}
          zoom={zoom}
        />
      )}
      {ghostPlacement && (
        <div
          className="ghost-artboard-frame"
          data-testid="ghost-artboard"
          data-ghost-kind={ghostPlacement.kind}
          style={{
            left: ghostPlacement.x,
            top: ghostPlacement.y,
            width: ghostPlacement.width,
            height: ghostPlacement.height,
            borderRadius: ghostPlacement.borderRadius,
          }}
        >
          <span className="ghost-artboard-label" style={{ fontSize: 12 * labelScale }}>
            {ghostPlacement.name}
          </span>
          <span className="ghost-artboard-size" style={{ transform: `scale(${labelScale})` }}>
            {ghostPlacement.width} × {ghostPlacement.height}
          </span>
        </div>
      )}
    </>
  );
}
