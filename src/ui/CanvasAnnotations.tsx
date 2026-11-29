import { useCallback, useEffect, useRef } from "react";
import type { Rect } from "../contracts/common.js";
import type { SceneGroup } from "./scene.js";
import type { useCanvasAnnotations } from "./useCanvasAnnotations.js";
import { CanvasAnnotationObject } from "./CanvasAnnotationObject.js";
import "./annotations.css";

type Controller = ReturnType<typeof useCanvasAnnotations>;

export function CanvasAnnotations({
  groups,
  zoom,
  enabled,
  controller,
  onBounds,
}: {
  groups: SceneGroup[];
  zoom: number;
  enabled: boolean;
  controller: Controller;
  onBounds: (bounds: Map<string, Rect[]>) => void;
}) {
  const draft = controller.draft;
  const orphanSelection =
    controller.selection && controller.dirty && !controller.selected
      ? controller.selection
      : null;
  const draftGroup = groups.find(
    ({ page }) => page.id === controller.draftPageId,
  );
  const lastDraftOffset = useRef<{
    pageId: string;
    offset: SceneGroup["offset"];
  } | null>(null);
  if (draft && draftGroup)
    lastDraftOffset.current = {
      pageId: draftGroup.page.id,
      offset: draftGroup.offset,
    };
  const previousOffset =
    lastDraftOffset.current?.pageId === controller.draftPageId
      ? lastDraftOffset.current.offset
      : null;
  const measurements = useRef(
    new Map<string, { pageId: string; rect: Rect }>(),
  );
  const latest = useRef(onBounds);
  latest.current = onBounds;
  const onMeasure = useCallback(
    (key: string, pageId: string, rect: Rect | null) => {
      const previous = measurements.current.get(key)?.rect;
      if (
        rect &&
        previous &&
        rect.x === previous.x &&
        rect.y === previous.y &&
        rect.width === previous.width &&
        rect.height === previous.height
      )
        return;
      if (rect) measurements.current.set(key, { pageId, rect });
      else measurements.current.delete(key);
      const bounds = new Map<string, Rect[]>();
      measurements.current.forEach((entry) =>
        bounds.set(entry.pageId, [
          ...(bounds.get(entry.pageId) ?? []),
          entry.rect,
        ]),
      );
      latest.current(bounds);
    },
    [],
  );
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        !(controller.selection || controller.draft) ||
        !enabled
      )
        return;
      if (
        event.target instanceof Element &&
        event.target.closest("input, textarea, select, [contenteditable]")
      )
        return;
      if (event.key === "Escape") {
        event.preventDefault();
        controller.cancel();
      }
      if (
        (event.key === "Delete" || event.key === "Backspace") &&
        controller.selection &&
        !controller.readOnly
      ) {
        event.preventDefault();
        void controller.remove();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [controller, enabled]);

  return (
    <>
      {groups.flatMap(({ page, offset }) =>
        (page.annotations ?? []).map((annotation) => {
          const selected =
            controller.selection?.pageId === page.id &&
            controller.selection.id === annotation.id;
          return (
            <CanvasAnnotationObject
              key={JSON.stringify([page.id, annotation.id])}
              pageId={page.id}
              id={annotation.id}
              value={
                selected && controller.draft ? controller.draft : annotation
              }
              offset={offset}
              zoom={zoom}
              enabled={enabled}
              selected={selected}
              editing={selected && controller.editing}
              controller={controller}
              onMeasure={onMeasure}
            />
          );
        }),
      )}
      {!controller.selection &&
        draft &&
        groups
          .filter(({ page }) => page.id === controller.draftPageId)
          .map(({ page, offset }) => (
            <CanvasAnnotationObject
              key={JSON.stringify([page.id, null])}
              pageId={page.id}
              id={null}
              value={draft}
              offset={offset}
              zoom={zoom}
              enabled={enabled}
              selected
              editing
              controller={controller}
              onMeasure={onMeasure}
            />
          ))}
      {orphanSelection && draft && (
        <CanvasAnnotationObject
          key={JSON.stringify([orphanSelection.pageId, orphanSelection.id])}
          pageId={orphanSelection.pageId}
          id={orphanSelection.id}
          value={draft}
          offset={previousOffset ?? { x: 0, y: 0 }}
          zoom={zoom}
          enabled={enabled}
          selected
          editing
          orphan
          recovery={!previousOffset}
          controller={controller}
          onMeasure={onMeasure}
        />
      )}
    </>
  );
}
