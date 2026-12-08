import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { UiState } from "../contracts/ui-session.js";
import type { DesignClient } from "./api.js";
import type { CameraStore } from "./cameraStore.js";
import { jsonSchema } from "./models.js";

interface CanvasUiWrites { value?: string; tail: Promise<unknown> }
let activeView: ((signal: AbortSignal) => Promise<unknown>) | undefined;

function saveView(client: DesignClient, workingCopyId: string, state: UiState, writes: CanvasUiWrites, signal: AbortSignal) {
  const pending = writes.tail.catch(() => undefined).then(() => {
    signal.throwIfAborted();
    return client.operation("design_save_ui_state", { workingCopyId, ...state }, jsonSchema, signal);
  });
  writes.tail = pending;
  return pending;
}

export async function saveCanvasViewBeforeUpdate(signal: AbortSignal): Promise<void> {
  const save = activeView;
  if (!save) return;
  signal.throwIfAborted();
  let abort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try { await Promise.race([aborted, save(signal)]); }
  finally { signal.removeEventListener('abort', abort); }
}

function serializeUiState(selectedIds: readonly string[], camera: UiState["camera"], pageId: string | undefined): string {
  const { x, y, zoom } = camera;
  return JSON.stringify({ selectedIds, camera: { x, y, zoom }, pageId: pageId ?? "" });
}

export function useCanvasUiState(client: DesignClient, workingCopyId: string | undefined,
  selection: Omit<UiState, "camera">, cameraStore: CameraStore, setOnline: (online: boolean) => void): void {
  const last = useMemo<CanvasUiWrites>(() => ({ tail: Promise.resolve() }), [client, workingCopyId]);
  const selectionKey = JSON.stringify({ selectedIds: selection.selectedIds, pageId: selection.pageId ?? "" });
  const latestSelection = useRef(selection);
  latestSelection.current = selection;

  useLayoutEffect(() => {
    if (!workingCopyId || !client.can("design_save_ui_state")) return;
    const save = (signal: AbortSignal) => saveView(
      client,
      workingCopyId,
      { ...latestSelection.current, camera: cameraStore.get() },
      last,
      signal,
    );
    activeView = save;
    return () => { if (activeView === save) activeView = undefined; };
  }, [client, workingCopyId, last, cameraStore, selectionKey]);

  useEffect(() => {
    if (!workingCopyId || !client.can("design_save_ui_state")) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(timer);
      timer = undefined;
      const currentSelection = latestSelection.current;
      const camera = cameraStore.get();
      const serialized = serializeUiState(currentSelection.selectedIds, camera, currentSelection.pageId);
      // Initialization restores or chooses a view. Only subsequent changes need a write.
      last.value ??= serialized;
      if (last.value === serialized) return;
      timer = setTimeout(() => {
        const previous = last.value;
        last.value = serialized;
        const snapshot: UiState = { ...currentSelection, camera };
        void saveView(client, workingCopyId, snapshot, last, AbortSignal.timeout(8000)).catch(() => {
          if (last.value === serialized) last.value = previous;
          setOnline(false);
        });
      }, 350);
    };
    schedule();
    const unsubscribe = cameraStore.subscribe(schedule);
    return () => {
      unsubscribe();
      clearTimeout(timer);
    };
  }, [client, workingCopyId, last, cameraStore, selectionKey, setOnline]);
}
