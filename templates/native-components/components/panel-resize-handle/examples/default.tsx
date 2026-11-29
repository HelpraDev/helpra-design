import { useState } from "react";
import { PanelResizeHandle } from "../PanelResizeHandle";

export default function Example() {
  const [width, setWidth] = useState(280);
  return (
    <PanelResizeHandle data-component-variant="default" label="Ширина панели" orientation="vertical" value={width} min={220} max={400}
        resizeProps={{ onKeyDown: event => {
          if (event.key === "ArrowRight") setWidth(Math.min(400, width + 10));
          if (event.key === "ArrowLeft") setWidth(Math.max(220, width - 10));
        } }} />
  );
}
