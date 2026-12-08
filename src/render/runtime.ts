import { browserUuid } from '../shared/browser-uuid.js';
import { cssComponents } from './runtime-css-values.js';
import { readAuthoredStyles } from './runtime-cascade.js';
import { inspectNodeStyles } from './runtime-styles.js';
import { inspectedStylePropertySchema, QUERY_TREE_MAX_BYTES } from '../contracts/render.js';
import { observeStylesheets } from './runtime-cssom.js';
import { createRuntimeDom } from './runtime-dom.js';
import { createTreeDelivery } from './runtime-lazy.js';
import { createLengthProbe } from './runtime-lengths.js';
import { createSpacing } from './runtime-spacing.js';
import { createRuntimeTransitions } from './runtime-transitions.js';
import { runtimeTooltipTokens } from './runtime-tooltip-tokens.js';
import { installArchiveWorkspaceNavigation } from './runtime-archive-workspace.js';
import { openRuntimeChannel } from './runtime-channel.js';
import { publishDocumentReadiness, trackPreviewStatus } from './runtime-readiness.js';
import { handlePreviewNavigationKey } from "./runtime-keyboard.js";
import { protectEditorFocus } from './runtime-focus.js';
import { createRuntimeCanvasInput } from './runtime-canvas-input.js';
import { capturePreviewPng } from './runtime-preview-capture.js';
import { createPreviewCaptureHandler, trackPreviewTopLayer } from './runtime-capture-channel.js';
import { createCaptureCssSyntax } from './runtime-capture-css-syntax.js';
import { createCaptureSvg } from './runtime-capture-svg.js';
import { createCaptureProgress } from './runtime-capture-progress.js';
import { createCaptureInlineLayout } from './runtime-capture-inline-layout.js';
import { installPreviewContextMenu } from './runtime-context-menu.js';
import { captureStylesheetRules } from './runtime-capture-styles.js';
import { CAPTURE_CSS_BUDGET, type CaptureCssBudget } from './capture-css-budget.js';
import { previewCaptureCrop } from './preview-capture-geometry.js';
import type { ComputedNodeStyles, NodeStylesResult, PreviewPan, PreviewTransitionRule, SourceLocation } from '../contracts/render.js';
export interface RuntimeOptions { renderId: string; channelId: string; controlOrigin: string; scenario: string; sources: Record<string, SourceLocation>; tokenPaths?: Record<string, string>; linkedStyles?: Record<string, string>; captureFonts?: Record<string, string>; archiveWorkspaceNavigation?: true; privateChannel?: boolean }

/** Serialized owned SDK. It has no API, filesystem or evaluation commands. */
function installRuntime(options: RuntimeOptions, makeDom: typeof createRuntimeDom, makeDelivery: typeof createTreeDelivery, makeSpacing: typeof createSpacing, makeTransitions: typeof createRuntimeTransitions, makeLengthProbe: typeof createLengthProbe, watchStylesheets: typeof observeStylesheets, inspectStyles: typeof inspectNodeStyles, readAuthored: typeof readAuthoredStyles, components: typeof cssComponents, properties: (keyof ComputedNodeStyles)[], byteLimit: number, makeChannel: typeof openRuntimeChannel, makeCanvasInput: typeof createRuntimeCanvasInput, protectFocus: typeof protectEditorFocus, publishReadiness: typeof publishDocumentReadiness, trackStatus: typeof trackPreviewStatus, makeCapture: typeof createPreviewCaptureHandler, capturePng: typeof capturePreviewPng, captureStyles: typeof captureStylesheetRules, planCrop: typeof previewCaptureCrop, tooltipTokens: string, handleNavigationKey: typeof handlePreviewNavigationKey, cssBudget: CaptureCssBudget, trackTopLayer: typeof trackPreviewTopLayer,
 makeSyntax: typeof createCaptureCssSyntax, makeSvg: typeof createCaptureSvg, makeProgress: typeof createCaptureProgress,
 makeInlineLayout: typeof createCaptureInlineLayout,
 makeContextMenu: typeof installPreviewContextMenu, createId: () => string, preparation?: Promise<unknown>): void {
 const protocol = 'helpra-design-preview';
 let mode = 'view';
 let fullscreenNavigation = false;
 const focusMode = protectFocus();
 let selected: Element | null = null;
 const channel = makeChannel(options, protocol);
 const { send } = channel;
 const status = trackStatus(send, Boolean(preparation));
 let leaving = false;
 const topLayerOrder = trackTopLayer();
 const syntax = makeSyntax();
 const capture = makeCapture((rect, scale, crop, assets, signal) => capturePng(rect, scale, crop, assets, signal, captureStyles, components, cssBudget, topLayerOrder, syntax, makeSvg, makeProgress, makeInlineLayout), planCrop, { fonts: options.captureFonts ?? {}, linkedStyles: options.linkedStyles ?? {} },
  (requestId, png) => send('preview-capture', { requestId, png }));
 let reportPanOrigin = false;
 let pan: { origin?: PreviewPan['origin']; pointerId: number; button: PreviewPan['button']; target: Element; startX: number; startY: number; screenX: number; screenY: number; moved: boolean } | undefined;
 const buttonMask = (button: number) => button === 1 ? 4 : button === 2 ? 2 : 1;
 const scrollFadeStyle = document.createElement('style');
 scrollFadeStyle.dataset.helpraInternal = '';
 // Adjacent mask layers can round apart at fractional scale. The opaque
 // scrollbar mask still covers the gutter when the fade extends beneath it.
 scrollFadeStyle.textContent = 'html .helpra-scroll-edges { mask-size: 100% 100%, var(--helpra-fade-gutter, 0px) 100%; }';
 document.head.append(scrollFadeStyle);
 const cursorStyle = document.createElement('style');
 cursorStyle.dataset.helpraInternal = '';
 const updateCursor = (): void => {
  if (mode !== 'comment') { cursorStyle.remove(); return; }
  // Disabled controls with pointer-events:none must participate in comment hit testing.
  cursorStyle.textContent = ':disabled, [aria-disabled="true"] { pointer-events:auto!important; }';
  if (!cursorStyle.isConnected) document.head.append(cursorStyle);
 };
 const suppress = (event: Event): void => { event.preventDefault(); event.stopImmediatePropagation(); };
 const contextMenu = makeContextMenu(send, suppress, () => pan, createId);
 const canvasInput = makeCanvasInput(() => mode === 'inspect', action => send('canvas-selection', action), suppress, event => send('marquee', event));
 const reportHover = (event: PointerEvent) => {
  if (event.isTrusted && event.isPrimary && event.pointerType !== 'touch' && event.relatedTarget === null) {
   send('preview-hover', event.type === 'pointerover');
  }
 };
 document.addEventListener('pointerover', reportHover, true);
 document.addEventListener('pointerout', reportHover, true);
 const finishPan = (phase: 'end' | 'cancel', event?: PointerEvent): void => {
  const current = pan; if (!current) return;
  pan = undefined;
  const sendDeferredMenu = contextMenu.finishPan(phase, current.button, current.moved);
  updateCursor();
  if (current.moved) {
   const payload: PreviewPan = { phase, pointerId: current.pointerId, button: current.button, buttons: event?.buttons ?? 0, screenX: event?.screenX ?? current.screenX, screenY: event?.screenY ?? current.screenY };
   send('pan', payload);
  }
  // Release can race a removed target or browser cancellation. State is already clear.
  try { if (current.target.hasPointerCapture(current.pointerId)) current.target.releasePointerCapture(current.pointerId); } catch { /* Capture was already lost. */ }
  sendDeferredMenu();
 };
 document.addEventListener('pointerdown', (event) => {
  if (pan) { suppress(event); return; }
  const button = event.button;
  if ((button !== 1 && button !== 2 && !(button === 0 && canvasInput.spacePan)) || !(event.buttons & buttonMask(button))) return;
  suppress(event);
  if (button === 2) contextMenu.startRightDrag();
  const target = event.target instanceof Element ? event.target : document.documentElement;
  const moved = button !== 2;
  const origin = reportPanOrigin && button === 2 ? { clientX: event.clientX, clientY: event.clientY } : undefined;
  pan = { origin, pointerId: event.pointerId, button, target, startX: event.screenX, startY: event.screenY, screenX: event.screenX, screenY: event.screenY, moved };
  updateCursor();
  if (moved) {
   send('pan', { phase: 'start', pointerId: pan.pointerId, button, buttons: event.buttons, screenX: pan.screenX, screenY: pan.screenY } satisfies PreviewPan);
   try { target.setPointerCapture(event.pointerId); } catch { finishPan('cancel', event); }
  }
 }, true);
 document.addEventListener('pointermove', (event) => {
  if (!pan) return;
  suppress(event);
  if (event.pointerId !== pan.pointerId) return;
  if (!(event.buttons & buttonMask(pan.button))) { finishPan('end', event); return; }
  if (!pan.moved) {
   if (Math.hypot(event.screenX - pan.startX, event.screenY - pan.startY) <= 4) return;
   pan.moved = true;
   contextMenu.discardPending();
   send('pan', { ...(pan.origin && { origin: pan.origin }), phase: 'start', pointerId: pan.pointerId, button: pan.button, buttons: event.buttons, screenX: pan.startX, screenY: pan.startY } satisfies PreviewPan);
   try { pan.target.setPointerCapture(event.pointerId); } catch { finishPan('cancel', event); return; }
  }
  pan.screenX = event.screenX; pan.screenY = event.screenY;
  send('pan', { phase: 'move', pointerId: pan.pointerId, button: pan.button, buttons: event.buttons, screenX: event.screenX, screenY: event.screenY } satisfies PreviewPan);
 }, true);
 document.addEventListener('pointerup', (event) => { if (!pan) return; suppress(event); if (event.pointerId === pan.pointerId) finishPan('end', event); }, true);
 document.addEventListener('pointercancel', (event) => { if (!pan) return; suppress(event); if (event.pointerId === pan.pointerId) finishPan('cancel', event); }, true);
 document.addEventListener('lostpointercapture', (event) => { if (event.pointerId === pan?.pointerId) finishPan('cancel', event); }, true);
 for (const type of ['mousedown', 'mousemove', 'mouseup', 'click', 'dragstart']) document.addEventListener(type, (event) => { if (pan) suppress(event); }, true);
 document.addEventListener('auxclick', (event) => { if (event.button === 1 || event.button === 2) suppress(event); }, true);
 canvasInput.listenForWheel(event => mode !== 'view' || event.ctrlKey || event.metaKey, () => Boolean(pan), payload => send('wheel', payload));
 for (const type of ['blur', 'pagehide']) addEventListener(type, () => finishPan('cancel'));
 const identify = (el: Element) => dom.identify(el, delivery.lazy);
 let highlighted: Element | null = null;
 let overlay: HTMLDivElement | undefined;
 const updateHighlight = (): void => {
  if (!overlay) return;
  if (mode === 'view' || !highlighted || !highlighted.isConnected) {
   // The inline reset overrides the browser's display:none for closed popovers.
   overlay.style.setProperty('display', 'none', 'important');
   if (overlay.matches(':popover-open')) overlay.hidePopover();
   return;
  }
  const rect = highlighted.getBoundingClientRect();
  overlay.style.cssText = `all:initial!important;position:fixed!important;inset:auto!important;pointer-events:none!important;margin:0!important;padding:0!important;border:0!important;background:transparent!important;left:${rect.x}px!important;top:${rect.y}px!important;width:${rect.width}px!important;height:${rect.height}px!important;`;
  if (!overlay.matches(':popover-open')) overlay.showPopover();
 };
 const highlight = (element: Element | null): void => {
  highlighted = element;
  if (!overlay && highlighted) {
   overlay = document.createElement('div'); overlay.dataset.helpraInternal = ''; overlay.popover = 'manual'; overlay.id = `helpra-selection-${createId()}`;
   const shadow = overlay.attachShadow({ mode: 'closed' }), outline = document.createElement('div');
   outline.style.cssText = 'position:absolute;inset:0;box-sizing:border-box;border:2px solid #d98261;'; shadow.append(outline);
   const backdrop = document.createElement('style'); backdrop.dataset.helpraInternal = ''; backdrop.textContent = `#${overlay.id}::backdrop{all:initial!important;background:transparent!important;backdrop-filter:none!important;opacity:0!important;pointer-events:none!important;}`;
   document.head.append(backdrop); document.documentElement.append(overlay);
  }
  updateHighlight();
 };
 const publishTree = (): void => send('tree', { nodes: inspect() });
 const delivery = makeDelivery(send, publishTree, () => {
  if (selected && !selected.isConnected) { selected = null; spacing.clear(); }
  updateHighlight();
 });
 let dom = makeDom(options.sources, byteLimit, delivery.observe, createId);
 const inspect = () => dom.inspect();
 const lengthProbe = makeLengthProbe();
 const cssSources = watchStylesheets(() => { if (delivery.lazy) delivery.schedule('resize'); });
 const spacing = makeSpacing(() => dom, delivery, () => selected, () => mode === 'inspect', send);
 const select = (el: Element | null) => { spacing.clear(); selected = el; highlight(el); };
 const revokeStatus = () => {
  leaving = true;
  status.revoke();
 };
 // A preview can initiate navigation without changing its host iframe's src.
 addEventListener('beforeunload', revokeStatus);
 addEventListener('pagehide', () => {
  revokeStatus();
  delivery.stop(); select(null);
  dom = makeDom(options.sources, byteLimit, delivery.observe, createId);
 });
 addEventListener('scroll', () => { updateHighlight(); delivery.schedule('scroll'); send('interaction-state', { mode, scroll: { x: scrollX, y: scrollY } }); }, { passive: true, capture: true });
 addEventListener('resize', () => delivery.schedule('resize'));
 const matches = (id: string, instance?: string) => Array.from(document.querySelectorAll('[data-design-id="' + CSS.escape(id) + '"]')).filter(el => instance === undefined || el.closest('[data-design-instance]')?.getAttribute('data-design-instance') === instance);
 const validId = (value: unknown): value is string => typeof value === 'string' && value.length <= 200 && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(value);
 const exactKeys = (value: Record<string, unknown>, keys: string[]): boolean => Object.keys(value).every((key) => keys.includes(key)) && keys.every((key) => key in value);
 const transitions = makeTransitions(() => mode, () => Boolean(pan), validId, shownAt => send('transition-hint-shown', { shownAt }), tooltipTokens, createId);
 channel.start(input => {
  if (!input || typeof input !== 'object') return;
  const value = input as Record<string, unknown>;
  if (!exactKeys(value, ['protocol', 'version', 'channelId', 'renderId', 'type', 'payload']) || value.protocol !== protocol || value.version !== 1 || value.renderId !== options.renderId || value.channelId !== options.channelId) return;
  delivery.beforeCommand();
  const payload = value.payload;
  if (value.type === 'highlight' && payload === null) {
   select(null);
   document.getSelection()?.removeAllRanges();
   return;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
  const data = payload as Record<string, unknown>;
  const selectionExtras = (el: Element | null) => {
   if (!el || mode !== 'inspect') return {};
   const sel = transitions.computeSelector(el);
   const hit = transitions.resolve(el);
   const dec = transitions.declarativeOf(el) ?? (hit?.triggerKind === 'declarative' ? hit.targetArtboardId : undefined);
   return {
    ...(sel ? { selector: sel } : {}),
    ...(dec ? { declarativeTarget: dec } : {}),
    ...(hit?.transitionId ? { matchedTransitionId: hit.transitionId } : {}),
   };
  };
  if (value.type === 'capture-preview' && exactKeys(data, ['requestId', 'rect', 'scale'])) {
   if (!leaving) capture.start(data);
  } else if (value.type === 'cancel-preview-capture' && exactKeys(data, ['requestId']) && validId(data.requestId)) {
   capture.cancel(data.requestId);
  } else if (value.type === 'query-preview-status' && exactKeys(data, ['requestId']) && validId(data.requestId)) {
   status.query(data.requestId, leaving);
  } else if (value.type === 'mode' && exactKeys(data, ['mode', ...('marqueeDragSlop' in data ? ['marqueeDragSlop'] : []), ...('fullscreenNavigation' in data ? ['fullscreenNavigation'] : [])]) && typeof data.mode === 'string' && ['view', 'inspect', 'comment'].includes(data.mode)) {
   const slop = data.marqueeDragSlop;
   fullscreenNavigation = data.mode === 'view' && data.fullscreenNavigation === true;
   canvasInput.setMarqueeDragSlop(data.mode === 'inspect' && typeof slop === 'number' && Number.isInteger(slop) && slop > 0 && slop <= 32 ? slop : undefined);
   focusMode(data.mode);
   spacing.clear();
   if (mode !== data.mode) { mode = data.mode; updateCursor(); highlight(highlighted); transitions.syncMode(); } send('interaction-state', { mode, scroll: { x: scrollX, y: scrollY } });
  } else if (value.type === 'dismiss-transition-hint' && exactKeys(data, ['shownAt']) && typeof data.shownAt === 'number' && Number.isFinite(data.shownAt) && data.shownAt > 0) {
   transitions.dismissTooltip(data.shownAt);
  } else if (value.type === 'set-transitions' && exactKeys(data, ['transitions', 'targets']) && Array.isArray(data.transitions) && data.targets && typeof data.targets === 'object' && !Array.isArray(data.targets)) {
   transitions.set(data.transitions as PreviewTransitionRule[], data.targets as Record<string, string>);
  } else if (value.type === 'pick-comment' && mode === 'comment' && exactKeys(data, ['x', 'y', 'pickId']) &&
    typeof data.x === 'number' && Number.isFinite(data.x) && typeof data.y === 'number' && Number.isFinite(data.y) &&
    typeof data.pickId === 'string' && data.pickId.length <= 200) {
   const hit = document.elementFromPoint(data.x, data.y);
   const target = hit?.closest('button, a[href], input, select, textarea, label, [role="button"]') ?? hit;
   const node = target && identify(target);
   select(node && (delivery.lazy || node.nodeId) ? target : null);
   send('selection', { node, pickId: data.pickId });
  } else if (value.type === 'reveal-comment-point' && exactKeys(data, ['x', 'y']) &&
    typeof data.x === 'number' && Number.isFinite(data.x) && typeof data.y === 'number' && Number.isFinite(data.y)) {
   scrollTo({ left: data.x - innerWidth / 2, top: data.y - innerHeight / 2, behavior: 'instant' });
  } else if (value.type === 'enable-pan-origin' && exactKeys(data, [])) reportPanOrigin = true;
  else if (value.type === 'enable-wheel-tracking' && exactKeys(data, [])) canvasInput.enableWheelTracking();
  else if (value.type === 'enable-lazy-tree' && exactKeys(data, ['requestId']) && validId(data.requestId)) delivery.enable(data.requestId);
  else if (value.type === 'query-tree' && exactKeys(data, [])) publishTree();
  else if (delivery.lazy && value.type === 'query-tree' && exactKeys(data, ['requestId']) && validId(data.requestId)) send('tree', dom.query(data.requestId, delivery.generation));
  else if (delivery.lazy && (value.type === 'select-dom' || value.type === 'highlight-dom') && exactKeys(data, ['generation', 'domId']) && data.generation === delivery.generation) {
   if (value.type === 'highlight-dom' && data.domId === null) { highlight(null); return; }
   const el = validId(data.domId) && dom.resolve(data.domId);
   if (!el) return;
   if (value.type === 'highlight-dom') highlight(el);
   else { const node = dom.single(el); if (node) { select(el); send('selection', { node, ...selectionExtras(el) }); } }
  } else if (delivery.lazy && value.type === 'query-node-styles' && exactKeys(data, [
   'generation', 'requestId', 'domId', ...(data.computedOnly === true ? ['computedOnly'] : []),
  ]) &&
   typeof data.generation === 'number' && Number.isSafeInteger(data.generation) && data.generation >= 0 && validId(data.requestId) && validId(data.domId)) {
   const reply = { requestId: data.requestId, generation: delivery.generation };
   let result: NodeStylesResult;
   if (data.generation !== reply.generation) result = { ...reply, status: 'stale' };
   else {
    const el = dom.resolve(data.domId);
    const styles = el && inspectStyles(el, properties, options.tokenPaths, target => readAuthored(target, components, cssSources, options.linkedStyles), components, lengthProbe, data.computedOnly === true);
    result = styles ? { ...reply, status: 'exact', domId: data.domId, styles } : { ...reply, status: el ? 'unavailable' : 'missing' };
   }
   send('node-styles', result);
  } else if (delivery.lazy && value.type === 'query-spacing' && exactKeys(data, ['generation', 'requestId', 'selectedId', 'hoveredId']) &&
   typeof data.generation === 'number' && Number.isSafeInteger(data.generation) && data.generation >= 0 && validId(data.requestId) && validId(data.selectedId) && validId(data.hoveredId)) {
   spacing.query(data.requestId, data.generation, data.selectedId, data.hoveredId);
  }
  else if ((value.type === 'select' || value.type === 'highlight' || value.type === 'query-rect') && typeof data.nodeId === 'string' && data.nodeId.length > 0 && data.nodeId.length <= 200 && (data.instanceId === undefined || typeof data.instanceId === 'string' && data.instanceId.length <= 200) && (value.type !== 'query-rect' || typeof data.requestId === 'string' && data.requestId.length <= 200) && Object.keys(data).every((key) => ['nodeId', 'instanceId', ...(value.type === 'query-rect' ? ['requestId'] : [])].includes(key))) {
   const elements = matches(data.nodeId, data.instanceId as string | undefined);
   if (value.type === 'query-rect') {
    send('rect', { requestId: data.requestId, ...dom.queryRect(elements, data.instanceId as string | undefined) });
    return;
   }
   const nodes = delivery.lazy ? elements.flatMap(el => dom.eligible(el) ? dom.single(el) ?? [] : []) :
    inspect().filter(node => node.nodeId === data.nodeId && (data.instanceId === undefined || node.instanceId === data.instanceId));
   if (nodes.length === 1 && nodes[0]) {
    const target = delivery.lazy ? dom.resolve(nodes[0].id) : elements.find(el => dom.eligible(el) && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0);
    select(target ?? null); send('selection', { node: nodes[0], ...selectionExtras(target ?? null) });
   }
  } else if (value.type === 'edit-action') {
   contextMenu.edit(data, exactKeys, validId);
  } else if (value.type === 'set-scenario' && exactKeys(data, ['scenario']) && typeof data.scenario === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(data.scenario)) send('diagnostic', { code: 'scenario_requires_render', message: 'Choose the scenario through a new render request.', severity: 'warning' });
 });
 delivery.start();
 document.addEventListener('click', (event) => {
  if (!(event.target instanceof Element)) return;
  const canvasClick = mode === 'view' ? undefined : canvasInput.click(event);
  if (canvasClick === 'drag') return;
  if (event.isTrusted) send('preview-click', null);
  if (canvasClick === 'toggle') return;
  if (mode === 'view') {
   const hit = transitions.resolve(event.target);
   if (hit) {
    event.preventDefault(); event.stopImmediatePropagation();
    transitions.hideHotspots();
    send('navigate-artboard', { targetArtboardId: hit.targetArtboardId, ...(hit.transitionId ? { transitionId: hit.transitionId } : {}), ...(hit.label ? { label: hit.label } : {}), triggerKind: hit.triggerKind, instant: true });
    return;
   }
   if (!event.target.closest('button, a, input, select, textarea, label, [role="button"], [contenteditable]')) {
    transitions.flashHotspots();
   }
   return;
  }
  if (mode === 'inspect' && !event.altKey && event.detail === 1) {
   const hit = transitions.resolve(event.target);
   if (hit) {
    event.preventDefault(); event.stopImmediatePropagation();
    send('navigate-artboard', { targetArtboardId: hit.targetArtboardId, ...(hit.transitionId ? { transitionId: hit.transitionId } : {}), ...(hit.label ? { label: hit.label } : {}), triggerKind: hit.triggerKind, instant: false });
    return;
   }
  }
  event.preventDefault(); event.stopImmediatePropagation(); select(event.target);
  const sel = mode === 'inspect' ? transitions.computeSelector(event.target) : undefined;
  const hit = mode === 'inspect' ? transitions.resolve(event.target) : null;
  const dec = mode === 'inspect' ? (transitions.declarativeOf(event.target) ?? (hit?.triggerKind === 'declarative' ? hit.targetArtboardId : undefined)) : undefined;
  send('selection', {
   node: identify(event.target),
   ...(mode === 'inspect' && event.detail === 2 ? { pickId: 'inline-text' } : {}),
   ...(sel ? { selector: sel } : {}),
   ...(dec ? { declarativeTarget: dec } : {}),
   ...(hit?.transitionId ? { matchedTransitionId: hit.transitionId } : {}),
  });
 }, true);
 // The SDK owns editor shortcuts before authored window handlers can stop propagation.
 window.addEventListener('keydown', (event) => {
  if (canvasInput.keyDown(event)) return;
  if (handleNavigationKey(event, mode, fullscreenNavigation, send, suppress)) return;
  if (mode === 'view' || !selected || event.key !== 'ArrowUp' || !event.altKey) return;
  event.preventDefault(); select(selected.parentElement); if (selected) send('selection', { node: identify(selected) });
 }, true);
 Object.defineProperty(window, '__HELPRA_DESIGN_INSPECT__', { value: inspect, writable: false, configurable: false });
 const documentReady = () => {
  delivery.attachBody();
  const mount = dom;
  const current = () => !leaving && dom === mount;
  const publish = () => {
   if (current()) void publishReadiness(options.scenario, current, send, status.prepare);
  };
  if (preparation) void preparation.then(publish);
  else publish();
 };
 addEventListener('pageshow', event => { if (event.persisted) { leaving = false; delivery.start(); documentReady(); } });
 if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', documentReady, { once: true }); else documentReady();
}

/** The public artboards run the same SDK from their bundled, isolated documents. */
export function installPreviewRuntime(options: RuntimeOptions, preparation?: Promise<unknown>): void {
 installRuntime(options, createRuntimeDom, createTreeDelivery, createSpacing, createRuntimeTransitions, createLengthProbe, observeStylesheets, inspectNodeStyles, readAuthoredStyles, cssComponents, inspectedStylePropertySchema.options, QUERY_TREE_MAX_BYTES, openRuntimeChannel, createRuntimeCanvasInput, protectEditorFocus, publishDocumentReadiness, trackPreviewStatus, createPreviewCaptureHandler, capturePreviewPng, captureStylesheetRules, previewCaptureCrop, runtimeTooltipTokens, handlePreviewNavigationKey, CAPTURE_CSS_BUDGET, trackPreviewTopLayer, createCaptureCssSyntax, createCaptureSvg, createCaptureProgress, createCaptureInlineLayout, installPreviewContextMenu, browserUuid, preparation);
}

export function runtimeScript({ archiveWorkspaceNavigation, ...options }: RuntimeOptions): string {
 const args = [JSON.stringify(options).replaceAll('<', '\\u003c'), createRuntimeDom.toString(), createTreeDelivery.toString(), createSpacing.toString(), createRuntimeTransitions.toString(), createLengthProbe.toString(), observeStylesheets.toString(), inspectNodeStyles.toString(), readAuthoredStyles.toString(), cssComponents.toString(), JSON.stringify(inspectedStylePropertySchema.options), QUERY_TREE_MAX_BYTES, openRuntimeChannel.toString(), createRuntimeCanvasInput.toString(), protectEditorFocus.toString(), publishDocumentReadiness.toString(), trackPreviewStatus.toString(), createPreviewCaptureHandler.toString(), capturePreviewPng.toString(), captureStylesheetRules.toString(), previewCaptureCrop.toString(), JSON.stringify(runtimeTooltipTokens), handlePreviewNavigationKey.toString(), JSON.stringify(CAPTURE_CSS_BUDGET), trackPreviewTopLayer.toString(), createCaptureCssSyntax.toString(), createCaptureSvg.toString(), createCaptureProgress.toString(), createCaptureInlineLayout.toString(), installPreviewContextMenu.toString(), browserUuid.toString()];
 const navigation = archiveWorkspaceNavigation ? `(${installArchiveWorkspaceNavigation.toString()})(${browserUuid.toString()});` : '';
 return `(()=>{const __name=(target,value)=>Object.defineProperty(target,"name",{value,configurable:true});(${installRuntime.toString()})(${args.join(',')});${navigation}})()`;
}
