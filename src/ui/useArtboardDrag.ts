import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { Rect } from "../contracts/common.js";
import type { Point } from "./artboardSelectionGeometry.js";
import { createDragGuides } from "./ArtboardDragGuides.js";
import { computeSmartSnap } from "./smartGuides.js";

export function useArtboardDrag() {
  const [guides] = useState(createDragGuides);
  const cancel = useRef<(() => void) | null>(null);
  useEffect(() => () => cancel.current?.(), []);

  function begin(
    event: React.PointerEvent,
    origin: Rect,
    siblings: Rect[],
    zoom: number,
    finish: (position?: Point) => void,
    group?: ReadonlySet<string>,
  ) {
    if (cancel.current) return;
    const target = event.currentTarget instanceof Element ? event.currentTarget.closest<HTMLElement>("article.artboard") : null;
    if (!target) return;
    const space = target.closest('.canvas-space');
    const elements = group && space ? [...space.querySelectorAll<HTMLElement>('article.artboard, .canvas-group-bounds')]
      .filter(element => element.dataset.artboardId ? group.has(element.dataset.artboardId) : true) : [target];
    const { clientX: startClientX, clientY: startClientY, pointerId } = event;
    const { x, y, width, height } = origin;
    let snap: ReturnType<typeof computeSmartSnap> | undefined;
    let frame = 0;
    let pointer: PointerEvent | undefined;
    function update(sample: PointerEvent) {
      const dx = sample.clientX - startClientX;
      const dy = sample.clientY - startClientY;
      if (!snap && Math.hypot(dx, dy) <= 3) return;
      snap = computeSmartSnap({ x: x + dx / zoom, y: y + dy / zoom, width, height }, siblings, {
        zoom, bypass: sample.altKey || sample.metaKey || sample.ctrlKey,
        lockAxisOrigin: sample.shiftKey ? origin : undefined,
      });
    }
    function move(sample: PointerEvent) {
      if (sample.pointerId !== pointerId) return;
      pointer = sample;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (pointer) update(pointer);
        draw();
      });
    }
    function draw() {
      if (!snap) return;
      for (const element of elements) {
        element.style.translate = `${snap.x - x}px ${snap.y - y}px`;
        element.classList.add("dragging-artboard");
      }
      guides.set(snap);
    }
    function release(sample: PointerEvent) {
      if (sample.pointerId !== pointerId) return;
      if (sample.type !== "pointerup") { cleanup(); return; }
      update(sample);
      const position = snap && { x: snap.x, y: snap.y };
      cleanup();
      // Hand off the drag translation to the scene before the next paint or pointerdown.
      if (position) flushSync(() => finish(position));
      else finish();
    }
    function cleanup() {
      detach();
      for (const element of elements) {
        element.style.removeProperty("translate");
        element.classList.remove("dragging-artboard");
      }
      cancel.current = null;
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      cleanup();
    }
    function detach() {
      cancelAnimationFrame(frame);
      guides.set(null);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      window.removeEventListener("blur", cleanup);
      document.removeEventListener("keydown", escape, true);
    }
    cancel.current = cleanup;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    window.addEventListener("blur", cleanup);
    document.addEventListener("keydown", escape, true);
  }

  return { begin, guides };
}
