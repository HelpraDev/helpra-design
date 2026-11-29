import { useEffect, useState } from "react";
import type { DrawingObservation, DrawingArtboardLayer } from "../../contracts/review.js";
import { backgroundCss, withArtboardColors } from "../artboardBackground.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import { drawingColorCss, smoothStrokePath } from "./drawingUtils.js";

export function DrawingSnapshot({ observation, layer }: { observation: DrawingObservation; layer: DrawingArtboardLayer }) {
  const { t } = useWorkbenchLanguage();
  const [png, setPng] = useState<string>();
  useEffect(() => {
    const canvas = document.createElement("canvas");
    const { width, height } = observation.viewport;
    const scale = Math.min(1, 2048 / Math.max(width, height));
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext("2d");
    if (!context) return;
    context.scale(scale, scale);
    context.lineCap = "round";
    context.lineJoin = "round";
    withArtboardColors(observation.theme, resolve => {
      context.fillStyle = resolve(backgroundCss(observation.background));
      context.fillRect(0, 0, width, height);
      for (const stroke of layer.strokes) {
        context.strokeStyle = resolve(drawingColorCss(stroke.colorToken));
        context.lineWidth = stroke.strokeWidth;
        context.stroke(new Path2D(smoothStrokePath(stroke.points)));
      }
    });
    const reader = new FileReader();
    let disposed = false;
    reader.onload = () => {
      if (!disposed && typeof reader.result === "string") setPng(reader.result);
    };
    canvas.toBlob(blob => {
      if (blob && !disposed) reader.readAsDataURL(blob);
    }, "image/png");
    return () => { disposed = true; };
  }, [layer, observation]);
  return png ? (
    <a className="drawing-snapshot" aria-label={t("drawingSnapshot")} href={png} download="drawing.png">
      <img src={png} alt="" />
      {t("drawingSnapshot")}
    </a>
  ) : null;
}
