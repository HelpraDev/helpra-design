import { useCallback, useEffect, useLayoutEffect, useMemo, useState, type RefObject } from "react";
import type { Camera } from "./camera.js";
import type { FrameRender } from "./canvas-render-state.js";
import { sameIds, selectMountedFrames, visibleWorkspace, type MountCandidate } from "./frameMounting.js";

interface Input {
  surface: RefObject<HTMLDivElement | null>;
  records: ReadonlyMap<string, FrameRender>;
  sceneKey: string;
  camera: Camera;
  /** Selected frame, pan-owning frame, comment draft and open discussion owners. */
  pinned: readonly (string | undefined)[];
}

function frameOwner(element: Element | null): string | undefined {
  return element?.closest<HTMLElement>("article.artboard[data-artboard-id]")?.dataset.artboardId;
}

/** Tracks the frame owning keyboard focus, including focus moved into its iframe. */
function useFocusedFrame(surface: RefObject<HTMLDivElement | null>) {
  const [focused, setFocused] = useState<string | undefined>();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      const active = document.activeElement;
      setFocused(active && surface.current?.contains(active) ? frameOwner(active) : undefined);
    };
    // Window blur fires before activeElement settles on the focused iframe.
    const later = () => {
      clearTimeout(timer);
      timer = setTimeout(read, 0);
    };
    window.addEventListener("focusin", read);
    window.addEventListener("focusout", later);
    window.addEventListener("blur", later);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focusin", read);
      window.removeEventListener("focusout", later);
      window.removeEventListener("blur", later);
    };
  }, [surface]);
  return focused;
}

/** Keeps live iframes only for visible, buffered or pinned frames. */
export function useMountedFrames({ surface, records, sceneKey, camera, pinned }: Input) {
  const focused = useFocusedFrame(surface);
  const pinnedKey = JSON.stringify([...pinned, focused].filter(Boolean).toSorted());
  const pinnedIds = useMemo(() => new Set<string>(JSON.parse(pinnedKey) as string[]), [pinnedKey]);
  const [mounted, setMounted] = useState<ReadonlySet<string>>(() => new Set());
  const isReady = useCallback(
    (id: string) => {
      const record = records.get(id)?.record;
      return Boolean(record?.previewUrl && record.artboardId === id);
    },
    [records],
  );
  const measure = useCallback(() => {
    const element = surface.current;
    if (!element) return;
    const bounds = element.getBoundingClientRect();
    const viewport = visibleWorkspace(bounds, innerWidth, innerHeight);
    // Batch layout reads before the state write.
    const frames: MountCandidate[] = [];
    for (const article of element.querySelectorAll<HTMLElement>("article.artboard[data-artboard-id]")) {
      const id = article.dataset.artboardId;
      if (id) frames.push({ id, rect: article.getBoundingClientRect(), ready: isReady(id) });
    }
    setMounted((previous) => {
      const next = selectMountedFrames({ frames, viewport, pinned: pinnedIds, mounted: previous });
      return sameIds(previous, next) ? previous : next;
    });
  }, [surface, isReady, pinnedIds]);

  useLayoutEffect(measure, [measure, camera.x, camera.y, camera.zoom, sceneKey]);
  useEffect(() => {
    const element = surface.current;
    if (!element) return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [surface, measure]);
  // A pinned frame mounts as soon as its render is available, before the next measurement.
  return useCallback((id: string) => mounted.has(id) || (pinnedIds.has(id) && isReady(id)), [mounted, pinnedIds, isReady]);
}
