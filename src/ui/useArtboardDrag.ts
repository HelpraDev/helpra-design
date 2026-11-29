import { useEffect, useRef, useState } from "react";
import type { Artboard } from "../contracts/project.js";
import type { Rect } from "../contracts/common.js";
import type { ArtboardDragState } from "./canvasPlacementOps.js";
import { createDragGuides } from "./ArtboardDragGuides.js";
import { computeSmartSnap } from "./smartGuides.js";

export function useArtboardDrag() {
  const [guides] = useState(createDragGuides);
  const cancel = useRef<(() => void) | null>(null);
  useEffect(() => () => cancel.current?.(), []);

  function begin(
    event: React.PointerEvent,
    board: Artboard,
    origin: Artboard["position"],
    siblings: Rect[],
    zoom: number,
    finish: (position?: Artboard["position"]) => void,
  ) {
    if (cancel.current) return;
    const target = event.currentTarget instanceof Element ? event.currentTarget.closest<HTMLElement>("article.artboard") : null;
    if (!target) return;
    const element = target;
    const { clientX: startClientX, clientY: startClientY, pointerId } = event;
    const { width, height } = board.viewport;
    const { x, y } = origin;
    const initial: ArtboardDragState = {
      artboardId: board.id, originX: x, originY: y, startClientX, startClientY,
      width, height, x, y, moved: false, snap: { x, y, lines: [], gaps: [] },
    };
    let latest = initial;
    let frame = 0;
    let pointer: PointerEvent | undefined;
    function update(sample: PointerEvent) {
      const dx = sample.clientX - startClientX;
      const dy = sample.clientY - startClientY;
      if (!latest.moved && Math.hypot(dx, dy) <= 3) return;
      const snap = computeSmartSnap({ x: x + dx / zoom, y: y + dy / zoom, width, height }, siblings, {
        zoom, bypass: sample.altKey || sample.metaKey || sample.ctrlKey,
        lockAxisOrigin: sample.shiftKey ? origin : undefined,
      });
      latest = { ...initial, x: snap.x, y: snap.y, moved: true, snap };
    }
    function move(sample: PointerEvent) {
      if (sample.pointerId !== pointerId) return;
      pointer = sample;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (pointer) update(pointer);
        if (!latest.moved) return;
        element.style.translate = `${latest.x - x}px ${latest.y - y}px`;
        element.classList.add("dragging-artboard");
        guides.set(latest.snap);
      });
    }
    function release(sample: PointerEvent) {
      if (sample.pointerId !== pointerId) return;
      if (sample.type === "pointerup") {
        update(sample);
        finish(latest.moved ? { x: latest.x, y: latest.y } : undefined);
      }
      cleanup();
    }
    function cleanup() {
      cancelAnimationFrame(frame);
      element.style.removeProperty("translate");
      element.classList.remove("dragging-artboard");
      guides.set(null);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      cancel.current = null;
    }
    cancel.current = cleanup;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
  }

  return { begin, guides };
}
