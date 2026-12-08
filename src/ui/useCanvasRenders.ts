import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { DesignClient, errorMessage } from "./api.js";
import { ApiError } from "./ApiError.js";
import { renderSchema, type OpenProject } from "./models.js";
import { validatePreviewRecord } from "./previewRecord.js";
import type { PendingArtboardEdits } from "./artboardPropertyEdits.js";
import type { RenderSourceChanges } from "./renderSourceChanges.js";
import { useDisplayedFrames } from "./useDisplayedFrames.js";
import type { CanvasScene } from "./scene.js";

export type { FrameRender } from "./canvas-render-state.js";
import { artboardDescriptor, cachedFrame, readyFrames, emptyFrames, CONCURRENCY, MAX_CAPACITY_RETRIES, type FrameRender, type RenderQueue, type CachedFrame } from "./canvas-render-state.js";
import { rankSceneFrames } from "./canvas-render-priority.js";
import type { CameraStore } from "./cameraStore.js";
import { MOUNT_BUFFER_PX } from "./frameMounting.js";
import type { Artboard } from "../contracts/project.js";
import type { RenderRecord } from "../contracts/render.js";

/**
 * Render records load progressively and are cached within the same source and visibility version.
 * Workspace decides which of them keep a live iframe (see useMountedFrames).
 */
export function useCanvasRenders(
  client: DesignClient,
  project: OpenProject,
  scene: CanvasScene,
  selectedId: string,
  cameraStore: CameraStore,
  active: boolean,
  renderRevision: string,
  sourceChanges: RenderSourceChanges,
  pendingArtboardId = "",
  pendingArtboardEdits?: ReadonlyMap<string, PendingArtboardEdits>,
  fullscreenArtboard?: Artboard,
) {
  const [snapshot, setSnapshot] = useState({ key: "", frames: emptyFrames });
  const run = useRef<RenderQueue | null>(null);
  const inFlight = useRef(0);
  const inFlightControllers = useRef(new Map<string, AbortController>());
  const cache = useRef({
    scope: "", revision: "",
    frames: new Map<string, CachedFrame>(),
    loading: new Map<string, string>(),
    controller: new AbortController(),
  });
  const elements = useRef(new Map<string, HTMLElement>());
  const visible = useRef(new Set<string>());
  const eligible = useRef(new Set<string>());
  const observer = useRef<IntersectionObserver | null>(null);
  const latestProject = useRef(project);
  latestProject.current = project;
  const sceneFramesRef = useRef(scene.frames);
  sceneFramesRef.current = scene.frames;
  const enabled = useRef(active);
  enabled.current = active;
  const selected = useRef(selectedId);
  selected.current = selectedId;
  // Descriptor identity, unlike selection and approval metadata, defines the lifetime of render records.
  const artboardList = useMemo(() => {
    const boards = scene.frames.map(({ artboard }) => artboard);
    if (fullscreenArtboard && !boards.some(({ id }) => id === fullscreenArtboard.id)) boards.push(fullscreenArtboard);
    return boards.filter(({ id }) => id !== pendingArtboardId)
      .map(artboard => pendingArtboardEdits?.get(artboard.id)?.before ?? artboard);
  }, [scene.frames, pendingArtboardId, pendingArtboardEdits, fullscreenArtboard]);
  const fullscreenId = useRef(fullscreenArtboard?.id);
  fullscreenId.current = fullscreenArtboard?.id;
  const rankRenders = useCallback(() => {
    const ranked = rankSceneFrames(elements.current, sceneFramesRef.current, cameraStore.get(), selected.current);
    const priority = fullscreenId.current;
    if (!priority) return ranked;
    return {
      visible: [priority, ...ranked.visible.filter(id => id !== priority)],
      near: ranked.near.filter(id => id !== priority),
    };
  }, [cameraStore]);
  const artboards = useRef(artboardList);
  artboards.current = artboardList;
  const descriptorKey = useMemo(
    () => artboardList.map(artboardDescriptor).join("\0"),
    [artboardList],
  );
  // Fast topology edits preserve unaffected previews. Newly needed frames render from
  // the latest project revision even while this cache generation remains valid.
  const scopeKey = JSON.stringify([
    client.origin,
    project.projectId,
    project.workingCopyId,
    project.visibilityVersion,
  ]);
  const generation = useMemo(() => {
    const prior = cache.current;
    const frames = new Map<string, CachedFrame>();
    const paths = prior.scope === scopeKey ? sourceChanges.between(prior.revision, renderRevision) : undefined;
    if (paths) {
      for (const [id, cached] of prior.frames) {
        const inputs = cached.frame.record?.dependencyPaths;
        if (inputs && !inputs.some(path => paths.has(path))) frames.set(id, cached);
      }
    }
    return { scope: scopeKey, revision: renderRevision, frames, loading: new Map<string, string>(), controller: new AbortController() };
  }, [scopeKey, renderRevision, sourceChanges]);
  const renderKey = JSON.stringify([scopeKey, renderRevision, descriptorKey]);
  const frames = useMemo(() => snapshot.key === renderKey
    ? snapshot.frames : readyFrames(generation.frames, artboardList), [snapshot, renderKey, generation, artboardList]);
  const [expiredGrants] = useState(() => new WeakSet<RenderRecord>());
  const { displayed, presentFrame } = useDisplayedFrames(scopeKey, artboardList, frames, expiredGrants);
  const currentDisplay = useRef(displayed);
  currentDisplay.current = displayed;

  const pump = useCallback((queue: RenderQueue): void => {
    if (queue.retired || run.current !== queue || !enabled.current) return;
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
      const reqController = new AbortController();
      const onParentAbort = () => reqController.abort();
      if (queue.signal.aborted) reqController.abort();
      else queue.signal.addEventListener("abort", onParentAbort, { once: true });
      inFlightControllers.current.set(id, reqController);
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
          reqController.signal,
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
          if (enabled.current) {
            const ranked = rankRenders();
            visible.current = new Set(ranked.visible);
            eligible.current = new Set([...ranked.visible, ...ranked.near]);
          }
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
              if (enabled.current) {
                const ranked = rankRenders();
                visible.current = new Set(ranked.visible);
                eligible.current = new Set([...ranked.visible, ...ranked.near]);
              }
              if (!eligible.current.has(id)) {
                queue.frames.delete(id);
                queue.retries.delete(id);
                setSnapshot({ key: queue.key, frames: new Map(queue.frames) });
                return;
              }
              queue.pending.push(id);
              pump(queue);
            }, 500 * 2 ** attempts + Math.random() * 150);
            queue.timers.set(id, timer);
          } else {
            queue.frames.set(id, { status: "error", error: errorMessage(reason) });
          }
        })
        .finally(() => {
          queue.signal.removeEventListener("abort", onParentAbort);
          if (inFlightControllers.current.get(id) === reqController) inFlightControllers.current.delete(id);
          if (queue.loading.get(id) === descriptor) queue.loading.delete(id);
          inFlight.current--;
          if (!queue.retired && run.current === queue) {
            setSnapshot({ key: queue.key, frames: new Map(queue.frames) });
          }
          // The request retains its slot until completion; pump only current inputs.
          if (run.current) pump(run.current);
        });
    }
  }, [rankRenders]);

  const enqueueVisible = useCallback(() => {
    const queue = run.current;
    if (!queue || queue.retired) return;
    // Skip ranking only when every frame is in a terminal state
    // ("ready" or "error") and nothing is queued or loading.
    if (enabled.current && !queue.pending.length && !queue.timers.size && !queue.loading.size) {
      let allSettled = true;
      for (const id of queue.artboards.keys()) {
        const frame = queue.frames.get(id);
        if (!frame || frame.status === "queued" || frame.status === "loading") {
          allSettled = false;
          break;
        }
      }
      if (allSettled) return;
    }
    const ranked = enabled.current ? rankRenders() : { visible: [], near: [] };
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
  }, [rankRenders, pump]);

  useEffect(() => {
    cache.current = generation;
    const nextArtboards = new Map(artboards.current.map((item) => [item.id, item]));
    // Abort stale in-flight requests for artboards not on the newly active page/canvas
    // so page switches do not stall behind previous-page renders.
    for (const [id, controller] of inFlightControllers.current) {
      if (!nextArtboards.has(id)) controller.abort();
    }
    const queue: RenderQueue = {
      key: renderKey,
      retired: false,
      client,
      project,
      renderRevision,
      cache: cache.current.frames,
      loading: cache.current.loading,
      signal: cache.current.controller.signal,
      pending: [],
      retries: new Map(),
      timers: new Map(),
      frames: readyFrames(cache.current.frames, artboards.current),
      artboards: nextArtboards,
    };
    run.current = queue;
    setSnapshot({ key: renderKey, frames: new Map(queue.frames) });
    enqueueVisible();
    return () => {
      // In-flight work can still serve the next queue with the same source revision.
      queue.retired = true;
      queue.timers.forEach(timer => clearTimeout(timer));
      queue.timers.clear();
      if (run.current === queue) run.current = null;
    };
  }, [renderKey, enqueueVisible, client]);

  useEffect(() => () => generation.controller.abort(), [generation]);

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
  }, [active, selectedId, renderKey, fullscreenArtboard?.id, enqueueVisible]);
  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = cameraStore.subscribe(() => {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        enqueueVisible();
      }, 60);
    });
    return () => {
      unsubscribe();
      clearTimeout(timer);
    };
  }, [cameraStore, active, enqueueVisible]);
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
  const renew = useCallback((record: RenderRecord) => {
    const queue = run.current;
    const id = record.artboardId;
    if (!queue || queue.retired) return;
    const latest = queue.frames.get(id)?.record;
    if (latest !== record && currentDisplay.current.get(id)?.record !== record) return;
    expiredGrants.add(record);
    if (latest === record) {
      queue.frames.delete(id);
      queue.cache.delete(id);
    }
    setSnapshot({ key: queue.key, frames: new Map(queue.frames) });
    enqueueVisible();
  }, [enqueueVisible, expiredGrants]);
  const selectedFrame = displayed.get(selectedId);
  const request = frames.get(selectedId) ?? selectedFrame;
  return {
    frames: displayed,
    observeFrame,
    retry,
    renew,
    presentFrame,
    record: selectedFrame?.record ?? null,
    busy:
      request?.status === "queued" || request?.status === "loading",
    error: request?.error ?? "",
  };
}
