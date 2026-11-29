import { useCallback, useEffect, useRef } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";

interface StageScrollbarProps {
  readonly stageRef: { current: HTMLElement | null };
}

interface StageScrollbarDragState {
  readonly grabOffset: number;
  readonly pointerId: number;
  readonly trackTop: number;
}

interface StageScrollbarGeometry {
  readonly maxScrollTop: number;
  readonly maxThumbOffset: number;
  readonly thumbHeight: number;
  readonly thumbOffset: number;
}

const minimumStageScrollbarThumbHeight = 32;

export function StageScrollbar({ stageRef }: StageScrollbarProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const dragStateRef = useRef<StageScrollbarDragState | null>(null);

  const updateThumb = useCallback(() => {
    const stage = stageRef.current;
    const track = trackRef.current;
    if (!stage || !track) {
      return;
    }

    const geometry = stageScrollbarGeometryFor(stage, track.clientHeight);
    track.toggleAttribute("data-visible", geometry !== null);
    if (geometry === null) {
      return;
    }

    track.style.setProperty("--helpra-stage-scrollbar-thumb-height", `${geometry.thumbHeight}px`);
    track.style.setProperty("--helpra-stage-scrollbar-thumb-offset", `${geometry.thumbOffset}px`);
  }, [stageRef]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) {
      return;
    }

    const resizeObserver = new ResizeObserver(updateThumb);
    resizeObserver.observe(stage);
    const track = trackRef.current;
    if (track) {
      resizeObserver.observe(track);
    }
    const body = stage.querySelector(".helpra-stage__body");
    if (body) {
      resizeObserver.observe(body);
    }
    stage.addEventListener("scroll", updateThumb, { passive: true });
    window.addEventListener("resize", updateThumb);
    updateThumb();

    return () => {
      resizeObserver.disconnect();
      stage.removeEventListener("scroll", updateThumb);
      window.removeEventListener("resize", updateThumb);
    };
  }, [stageRef, updateThumb]);

  const scrollToPointer = useCallback(
    (clientY: number, grabOffset: number, trackTop: number) => {
      const stage = stageRef.current;
      const track = trackRef.current;
      if (!stage || !track) {
        return;
      }

      const geometry = stageScrollbarGeometryFor(stage, track.clientHeight);
      if (geometry === null) {
        return;
      }

      const nextThumbOffset = clamp(clientY - trackTop - grabOffset, 0, geometry.maxThumbOffset);
      stage.scrollTop = geometry.maxThumbOffset === 0
        ? 0
        : (nextThumbOffset / geometry.maxThumbOffset) * geometry.maxScrollTop;
    },
    [stageRef]
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const stage = stageRef.current;
      const track = trackRef.current;
      if (!stage || !track) {
        return;
      }

      const geometry = stageScrollbarGeometryFor(stage, track.clientHeight);
      if (geometry === null) {
        return;
      }

      const trackRect = track.getBoundingClientRect();
      const pointerOffset = event.clientY - trackRect.top;
      const isInsideThumb = pointerOffset >= geometry.thumbOffset
        && pointerOffset <= geometry.thumbOffset + geometry.thumbHeight;
      const grabOffset = isInsideThumb ? pointerOffset - geometry.thumbOffset : geometry.thumbHeight / 2;

      event.currentTarget.setPointerCapture(event.pointerId);
      dragStateRef.current = {
        grabOffset,
        pointerId: event.pointerId,
        trackTop: trackRect.top
      };
      scrollToPointer(event.clientY, grabOffset, trackRect.top);
      event.preventDefault();
    },
    [scrollToPointer, stageRef]
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const dragState = dragStateRef.current;
      if (!dragState || dragState.pointerId !== event.pointerId) {
        return;
      }

      scrollToPointer(event.clientY, dragState.grabOffset, dragState.trackTop);
      event.preventDefault();
    },
    [scrollToPointer]
  );

  const clearDragState = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragStateRef.current?.pointerId !== event.pointerId) {
      return;
    }

    dragStateRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }, []);

  return (
    <div
      aria-hidden="true"
      className="helpra-stage-scrollbar"
      onPointerCancel={clearDragState}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={clearDragState}
      ref={trackRef}
    >
      <span className="helpra-stage-scrollbar__thumb" />
    </div>
  );
}

function stageScrollbarGeometryFor(stage: HTMLElement, trackHeight = stage.clientHeight): StageScrollbarGeometry | null {
  const maxScrollTop = stage.scrollHeight - stage.clientHeight;
  if (maxScrollTop <= 0 || stage.clientHeight <= 0 || trackHeight <= 0) {
    return null;
  }

  const thumbHeight = Math.min(
    trackHeight,
    Math.max(minimumStageScrollbarThumbHeight, (stage.clientHeight / stage.scrollHeight) * trackHeight)
  );
  const maxThumbOffset = trackHeight - thumbHeight;
  return {
    maxScrollTop,
    maxThumbOffset,
    thumbHeight,
    thumbOffset: maxThumbOffset === 0
      ? 0
      : clamp((stage.scrollTop / maxScrollTop) * maxThumbOffset, 0, maxThumbOffset)
  };
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}
