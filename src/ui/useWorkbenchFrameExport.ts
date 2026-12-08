import { useCallback, useEffect, useState } from "react";
import type { DesignClient } from "./api.js";
import type { WorkbenchEditor, WorkbenchProjectState } from "./workbenchTypes.js";

export function useWorkbenchFrameExport(
  client: DesignClient,
  { selectedCanvasId, cameraStore }: Pick<WorkbenchProjectState, "selectedCanvasId" | "cameraStore">,
  selectedPageId: WorkbenchEditor["selectedPageId"],
) {
  const [frameExportMenu, setFrameExportMenu] = useState<{ artboardId: string; trigger: HTMLButtonElement } | null>(null);
  const closeFrameExport = useCallback(() => setFrameExportMenu(null), []);
  useEffect(closeFrameExport, [closeFrameExport, selectedCanvasId, selectedPageId]);
  useEffect(() => cameraStore.subscribe(closeFrameExport), [cameraStore, closeFrameExport]);

  const handleExportFrame = useCallback((artboardId: string, trigger: HTMLButtonElement) => {
    if (!client.can("design_export")) return;
    setFrameExportMenu(current => current?.artboardId === artboardId ? null : { artboardId, trigger });
  }, [client]);

  return { frameExportMenu, closeFrameExport, handleExportFrame };
}
