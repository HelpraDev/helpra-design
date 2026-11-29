import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { DesignClient, errorMessage } from "./api.js";
import { ApiError } from "./ApiError.js";
import { renderSchema, type OpenProject } from "./models.js";
import { validatePreviewRecord } from "./previewRecord.js";
import type { PendingArtboardEdits } from "./artboardPropertyEdits.js";
import type { CanvasScene } from "./scene.js";

export type { FrameRender } from "./canvas-render-state.js";
import { artboardDescriptor, cachedFrame, readyFrames, emptyFrames, CONCURRENCY, MAX_CAPACITY_RETRIES, type FrameRender, type RenderQueue, type CachedFrame } from "./canvas-render-state.js";
import { rankCanvasFrames } from "./canvas-render-priority.js";
import type { Camera } from "./camera.js";
import { MOUNT_BUFFER_PX } from "./frameMounting.js";

/**
 * Render records load progressively and stay cached by descriptor; Workspace decides which
 * of them keep a live iframe (see useMountedFrames).
 */
export function useCanvasRenders(
  client: DesignClient,
  project: OpenProject,
  scene: CanvasScene,
  selectedId: string,
  camera: Camera,
  active: boolean,
  renderRevision = project.contentRevision,
  pendingArtboardId = "",
  pendingArtboardEdits?: ReadonlyMap<string, PendingArtboardEdits>,
) {
  const [snapshot, setSnapshot] = useState({ key: "", frames: emptyFrames });
  const run = useRef<RenderQueue | null>(null);
  const inFlight = useRef(0);
  const cache = useRef({
    key: "",
    frames: new Map<string, CachedFrame>(),
    loading: new Map<string, string>(),
  });
  const elements = useRef(new Map<string, HTMLElement>());
  const visible = useRef(new Set<string>());
  const eligible = useRef(new Set<string>());
  const observer = useRef<IntersectionObserver | null>(null);
  const latestProject = useRef(project);
  latestProject.current = project;
  const enabled = useRef(active);
  enabled.current = active;
  const selected = useRef(selectedId);
  selected.current = selectedId;
  // Descriptor identity, unlike selection and approval metadata, defines the lifetime of render records.
  const artboardList = useMemo(
    () => scene.frames.filter(({ artboard }) => artboard.id !== pendingArtboardId)
      .map(({ artboard }) => pendingArtboardEdits?.get(artboard.id)?.before ?? artboard),
    [scene.frames, pendingArtboardId, pendingArtboardEdits],
  );
  const artboards = useRef(artboardList);
  artboards.current = artboardList;
  const descriptorKey = useMemo(
    () => artboardList.map(artboardDescriptor).join("\0"),
    [artboardList],
  );
  const sourceKey = JSON.stringify([
    client.origin,
    project.projectId,
    project.workingCopyId,
    renderRevision,
  ]);
  const renderKey = JSON.stringify([sourceKey, descriptorKey]);
  const frames =
    snapshot.key === renderKey
      ? snapshot.frames
      : cache.current.key === sourceKey
        ? readyFrames(cache.current.frames, artboards.current)
        : emptyFrames;

  const pump = useCallback((queue: RenderQueue): void => {
    if (queue.retired || run.current !== queue) return;
    const { client, project } = queue;
    let restored = false;
    queue.pending = queue.pending.filter((id) => {
      const artboard = queue.artboards.get(id);
      const cached = artboard && cachedFrame(queue.cache, artboard);
      if (!cached) return true;
      queue.frames.set(id, cached);
      restored = true;
      return false;
    });
    if (restored)
      setSnapshot({ key: queue.key, frames: new Map(queue.frames) });
    let candidates = queue.pending.length;
    while (
      inFlight.current < CONCURRENCY &&
      candidates-- > 0 &&
      queue.pending.length
    ) {
      const id = queue.pending.shift();
      if (!id) break;
      const artboard = queue.artboards.get(id);
      if (!artboard) continue;
      const descriptor = artboardDescriptor(artboard);
      // A retired same-source queue may still own this exact request.
      if (queue.loading.get(id) === descriptor) {
        queue.pending.push(id);
        continue;
      }
      if (!eligible.current.has(id)) {
        queue.frames.delete(id);
        continue;
      }
      // Overscan waits, but scanning must reach visible retries queued behind it.
      if (!visible.current.has(id) && [...visible.current].some(frameId => {
        const status = queue.frames.get(frameId)?.status;
        return status === "queued" || status === "loading";
      })) { queue.pending.push(id); continue; }
      inFlight.current++;
      queue.loading.set(id, descriptor);
      queue.frames.set(id, { status: "loading" });
      setSnapshot({ key: queue.key, frames: new Map(queue.frames) });
      const requestRevision = latestProject.current.contentRevision;
      void client
        .operation(
          "design_render",
          {
            workingCopyId: project.workingCopyId,
            artboardId: id,
            contentRevision: requestRevision,
            theme: artboard.theme,
            viewport: artboard.viewport,
            scenario: artboard.scenario.id,
          },
          renderSchema,
        )
        .then((result) => {
          const record = validatePreviewRecord(
            client,
            project,
            artboard,
            requestRevision,
            result,
          );
          const frame: FrameRender = {
            status:
              record.previewUrl && record.status === "ready"
                ? "ready"
                : "error",
            record,
            ...(record.status === "failed"
              ? {
                  error: record.diagnostics
                    .map((item) => item.message)
                    .join(" "),
                }
              : {}),
          };
          if (frame.status === "ready")
            queue.cache.set(id, {
              descriptor,
              frame,
            });
          const latestBoard = queue.artboards.get(id);
          if (!queue.retired && run.current === queue && latestBoard && artboardDescriptor(latestBoard) === descriptor)
            queue.frames.set(id, frame);
        })
        .catch((reason: unknown) => {
          if (queue.retired || run.current !== queue) return;
          if (!eligible.current.has(id)) { queue.frames.delete(id); return; }
          const attempts = queue.retries.get(id) ?? 0;
          const retryable = reason instanceof ApiError && reason.code === "resource_limit" &&
            !(typeof reason.details === "object" && reason.details !== null &&
              "retryable" in reason.details && reason.details.retryable === false);
          if (retryable && attempts < MAX_CAPACITY_RETRIES) {
            queue.retries.set(id, attempts + 1);
            queue.frames.set(id, { status: "queued" });
            const timer = setTimeout(() => {
              queue.timers.delete(id);
              if (queue.retired || run.current !== queue) return;
              queue.pending.push(id);
              pump(queue);
            }, 500 * 2 ** attempts + Math.random() * 150);
            queue.timers.set(id, timer);
          } else {
            queue.frames.set(id, { status: "error", error: errorMessage(reason) });
          }
        })
        .finally(() => {
          if (queue.loading.get(id) === descriptor) queue.loading.delete(id);
          inFlight.current--;
          if (!queue.retired && run.current === queue) {
            setSnapshot({ key: queue.key, frames: new Map(queue.frames) });
          }
          // The request retains its slot until completion; pump only current inputs.
          if (run.current) pump(run.current);
        });
    }
  }, []);

  const enqueueVisible = useCallback(() => {
    const queue = run.current;
    if (!queue || queue.retired) return;
    const ranked = enabled.current ? rankCanvasFrames(elements.current, selected.current) : { visible: [], near: [] };
    visible.current = new Set(ranked.visible);
    const ids = [...ranked.visible, ...ranked.near];
    eligible.current = new Set(ids);
    // Cancel unsent work and capacity timers; accepted server renders retain their slots.
    let changed = false;
    for (const [id, frame] of queue.frames) {
      if (eligible.current.has(id) || frame.status !== "queued") continue;
      clearTimeout(queue.timers.get(id));
      queue.timers.delete(id);
      queue.retries.delete(id);
      queue.frames.delete(id);
      changed = true;
    }
    queue.pending = ids.filter(id => {
      const frame = queue.frames.get(id);
      if (!queue.artboards.has(id) || frame && frame.status !== "queued" || queue.timers.has(id)) return false;
      if (!frame) {
        queue.frames.set(id, { status: "queued" });
        changed = true;
      }
      return true;
    });
    if (changed) setSnapshot({ key: queue.key, frames: new Map(queue.frames) });
    pump(queue);
  }, [pump]);

  useEffect(() => {
    if (cache.current.key !== sourceKey)
      cache.current = { key: sourceKey, frames: new Map(), loading: new Map() };
    const queue: RenderQueue = {
      key: renderKey,
      retired: false,
      client,
      project,
      renderRevision,
      cache: cache.current.frames,
      loading: cache.current.loading,
      pending: [],
      retries: new Map(),
      timers: new Map(),
      frames: readyFrames(cache.current.frames, artboards.current),
      artboards: new Map(artboards.current.map((item) => [item.id, item])),
    };
    run.current = queue;
    setSnapshot({ key: renderKey, frames: new Map(queue.frames) });
    enqueueVisible();
    return () => {
      // Aborting fetch cannot cancel a server render or release its shared slot.
      queue.retired = true;
      queue.timers.forEach(timer => clearTimeout(timer));
      queue.timers.clear();
      if (run.current === queue) run.current = null;
    };
  }, [renderKey, enqueueVisible, client]);

  useEffect(() => {
    const instance = new IntersectionObserver(
      () => {
        enqueueVisible();
      },
      { rootMargin: `${MOUNT_BUFFER_PX}px` },
    );
    observer.current = instance;
    elements.current.forEach((element) => instance.observe(element));
    return () => {
      instance.disconnect();
      visible.current.clear();
      observer.current = null;
    };
  }, [enqueueVisible]);

  useLayoutEffect(() => {
    enqueueVisible();
  }, [camera.x, camera.y, camera.zoom, active, selectedId, renderKey, enqueueVisible]);
  useEffect(() => {
    const surface = elements.current.values().next().value?.closest(".workspace");
    if (!surface || !active) return;
    const resize = new ResizeObserver(enqueueVisible);
    resize.observe(surface);
    return () => resize.disconnect();
  }, [active, renderKey, enqueueVisible]);
  const observeFrame = useCallback(
    (id: string, element: HTMLElement | null) => {
      const previous = elements.current.get(id);
      if (previous) observer.current?.unobserve(previous);
      if (element) {
        elements.current.set(id, element);
        observer.current?.observe(element);
      } else {
        elements.current.delete(id);
        visible.current.delete(id);
      }
    },
    [],
  );
  const retry = useCallback((id?: string) => {
    const queue = run.current;
    if (!queue || queue.retired) return;
    for (const [frameId, frame] of queue.frames) {
      if (frame.status !== "error" || id && frameId !== id) continue;
      queue.frames.delete(frameId);
      queue.retries.delete(frameId);
    }
    enqueueVisible();
  }, [enqueueVisible]);
  const selectedFrame = frames.get(selectedId);
  return {
    frames,
    observeFrame,
    retry,
    record: selectedFrame?.record ?? null,
    busy:
      selectedFrame?.status === "queued" || selectedFrame?.status === "loading",
    error: selectedFrame?.error ?? "",
  };
}
