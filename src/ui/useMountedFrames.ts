import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Rect } from '../contracts/common.js';
import type { CameraStore } from "./cameraStore.js";
import type { FrameRender } from "./canvas-render-state.js";
import { sameIds, selectMountedFrames, visibleWorkspace } from "./frameMounting.js";
import type { SceneFrame } from './scene.js';

interface Input {
  surface: RefObject<HTMLDivElement | null>;
  records: ReadonlyMap<string, FrameRender>;
  frames: readonly SceneFrame[];
  cameraStore: CameraStore;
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
export function useMountedFrames({ surface, records, frames, cameraStore, pinned }: Input) {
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
  const [bounds, setBounds] = useState<Rect>();
  useLayoutEffect(() => {
    const element = surface.current;
    if (!element) return;
    const measure = () => {
      const { x, y, width, height } = element.getBoundingClientRect();
      setBounds(previous => previous?.x === x && previous.y === y && previous.width === width && previous.height === height
        ? previous : { x, y, width, height });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    window.addEventListener('resize', measure);
    measure();
    return () => { observer.disconnect(); window.removeEventListener('resize', measure); };
  }, [surface]);

  const frameUpdate = useRef(0);
  useLayoutEffect(() => {
    if (!bounds || !frames.length) { setMounted(previous => previous.size ? new Set() : previous); return; }
    const viewport = visibleWorkspace(bounds, innerWidth, innerHeight);
    const compute = () => {
      frameUpdate.current = 0;
      const { x, y, zoom } = cameraStore.get();
      const candidates = frames.map(({ artboard, position }) => ({ id: artboard.id, ready: isReady(artboard.id), rect: {
        x: bounds.x + x + position.x * zoom, y: bounds.y + y + position.y * zoom,
        width: artboard.viewport.width * zoom, height: artboard.viewport.height * zoom,
      } }));
      setMounted(previous => {
        const next = selectMountedFrames({ frames: candidates, viewport, pinned: pinnedIds, mounted: previous });
        return sameIds(previous, next) ? previous : next;
      });
    };
    const schedule = () => {
      if (!frameUpdate.current) frameUpdate.current = requestAnimationFrame(compute);
    };
    schedule();
    const unsubscribe = cameraStore.subscribe(schedule);
    return () => {
      unsubscribe();
      cancelAnimationFrame(frameUpdate.current);
      frameUpdate.current = 0;
    };
  }, [bounds, frames, cameraStore, pinnedIds, isReady]);
  // A pinned frame mounts as soon as its render is available, before the next measurement.
  return useCallback((id: string) => mounted.has(id) || (pinnedIds.has(id) && isReady(id)), [mounted, pinnedIds, isReady]);
}
