import type { PreviewCaptureRequest } from '../contracts/render.js';
import type { capturePreviewPng } from './runtime-preview-capture.js';

import type { Rect } from '../contracts/common.js';
import type { previewCaptureCrop } from './preview-capture-geometry.js';

type CaptureAssets = Parameters<typeof capturePreviewPng>[3];
type CapturePng = (rect: Rect, scale: number, planCrop: typeof previewCaptureCrop, assets: CaptureAssets, signal: AbortSignal) => Promise<Blob>;

export function trackPreviewTopLayer() {
  const trackerKey = Symbol.for('helpra.preview.topLayerOrder');
  const trackedDocument: Document & { [trackerKey]?: WeakMap<Element, number> } = document;
  if (trackedDocument[trackerKey]) return trackedDocument[trackerKey];

  const order = new WeakMap<Element, number>();
  const trackedRoots = new WeakSet<ShadowRoot>();
  const handledEvents = new WeakSet<Event>();
  let opened = 0;

  function handleToggle(event: Event) {
    if (!event.isTrusted || !(event instanceof ToggleEvent) || handledEvents.has(event)) return;
    const target = event.composedPath?.()[0] ?? event.target;
    if (!(target instanceof Element)) return;
    handledEvents.add(event);
    if (event.newState === 'open' && target.matches(':modal, :popover-open')) order.set(target, ++opened);
    else order.delete(target);
  }

  function trackExistingRoots(container: Document | ShadowRoot) {
    for (const element of container.querySelectorAll('*')) {
      if (element.shadowRoot) trackRoot(element.shadowRoot);
    }
  }

  function trackRoot(root: ShadowRoot) {
    if (root.mode !== 'open' || trackedRoots.has(root)) return;
    trackedRoots.add(root);
    root.addEventListener('toggle', handleToggle, true);
    trackExistingRoots(root);
  }

  document.addEventListener('toggle', handleToggle, true);
  // Non-composed toggles stay in their shadow root, including on newly attached roots.
  const attachShadow = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (this: Element, init: ShadowRootInit) {
    const root = attachShadow.call(this, init);
    trackRoot(root);
    return root;
  };
  trackExistingRoots(document);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => trackExistingRoots(document), { once: true });
  }
  trackedDocument[trackerKey] = order;
  return order;
}

/** Serialized alongside the preview capture to validate and limit concurrent requests. */
export function createPreviewCaptureHandler(capture: CapturePng, planCrop: typeof previewCaptureCrop,
  assets: CaptureAssets, respond: (requestId: string, png: Blob | null) => void) {
  let active: { requestId: string; controller: AbortController } | undefined;
  const start = (data: Record<string, unknown>) => {
    const { requestId, rect, scale } = data;
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,200}$/.test(requestId) || (scale !== 1 && scale !== 2) ||
        typeof rect !== 'object' || !rect || !('x' in rect && 'y' in rect && 'width' in rect && 'height' in rect)) return;
    const { x, y, width, height } = rect;
    if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number' ||
        ![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return;
    if (active) { respond(requestId, null); return; }
    const crop: PreviewCaptureRequest['rect'] = { x, y, width, height };
    const request = { requestId, controller: new AbortController() };
    active = request;
    const finish = (png: Blob | null) => {
      if (active !== request) return;
      active = undefined;
      respond(requestId, png);
    };
    void capture(crop, scale, planCrop, assets, request.controller.signal).then(
      png => finish(png.size <= 16 * 1024 * 1024 ? png : null),
      () => finish(null),
    );
  };
  return {
    start,
    cancel(requestId: string) {
      if (active?.requestId !== requestId) return;
      active.controller.abort();
      active = undefined;
    },
  };
}
