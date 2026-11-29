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
import { installArchiveWorkspaceNavigation } from './runtime-archive-workspace.js';
import type { ComputedNodeStyles, NodeStylesResult, PreviewEvent, PreviewPan, PreviewTransitionRule, PreviewWheel, SourceLocation } from '../contracts/render.js';

export interface RuntimeOptions { renderId: string; channelId: string; controlOrigin: string; scenario: string; sources: Record<string, SourceLocation>; tokenPaths?: Record<string, string>; linkedStyles?: Record<string, string>; archiveWorkspaceNavigation?: true }

/** Serialized owned SDK. It has no API, filesystem or evaluation commands. */
function installRuntime(options: RuntimeOptions, makeDom: typeof createRuntimeDom, makeDelivery: typeof createTreeDelivery, makeSpacing: typeof createSpacing, makeTransitions: typeof createRuntimeTransitions, makeLengthProbe: typeof createLengthProbe, watchStylesheets: typeof observeStylesheets, inspectStyles: typeof inspectNodeStyles, readAuthored: typeof readAuthoredStyles, components: typeof cssComponents, properties: (keyof ComputedNodeStyles)[], byteLimit: number): void {
 const protocol = 'helpra-design-preview';
 let mode = 'view';
 let selected: Element | null = null;
 const send = (type: string, payload: unknown): void => { if (parent === window) return; parent.postMessage({ protocol, version: 1, channelId: options.channelId, renderId: options.renderId, type, payload }, options.controlOrigin); };
 type PreviewStatus = Extract<PreviewEvent, { type: 'preview-status' }>['payload'];
 let statusRequestId: string | null = null;
 let previewError: PreviewStatus['error'] = null;
 let leaving = false;
 const publishStatus = (): void => {
  if (statusRequestId !== null) send('preview-status', { requestId: statusRequestId, error: previewError } satisfies PreviewStatus);
 };
 const fail = (code: string, message: NonNullable<PreviewStatus['error']>): void => {
  previewError ??= message;
  send('diagnostic', { code, severity: 'error', message });
  publishStatus();
 };
 addEventListener('error', event => {
  if (event.target === window || event.target instanceof HTMLScriptElement) fail('preview_script_error', 'Preview script error.');
 }, true);
 addEventListener('unhandledrejection', () => fail('preview_unhandled_rejection', 'Unhandled promise rejection in preview.'));
 let pan: { pointerId: number; button: 1 | 2; target: Element; startX: number; startY: number; screenX: number; screenY: number; moved: boolean } | undefined;
 let lastRightDragMoved = false;
 type MenuSnapshot = {
  menuId: string;
  target: HTMLElement;
  isTextControl: boolean;
  selectionStart: number;
  selectionEnd: number;
  range?: { startContainer: Node; startOffset: number; endContainer: Node; endOffset: number };
  selectedText: string;
  truncated: boolean;
 };
 let pendingContextMenu: { clientX: number; clientY: number; editableTarget: boolean; selectedText: string; menuId?: string; editableReadOnly?: boolean; editableHasSelection?: boolean; selectionTruncated?: boolean } | null = null;
 let pendingContextSnapshot: MenuSnapshot | null = null;
 let contextMenuSnapshot: MenuSnapshot | null = null;
 const MAX_MENU_SELECTION_CHARS = 65536;
 document.addEventListener('focusin', (event) => {
  if (contextMenuSnapshot && event.target !== contextMenuSnapshot.target) contextMenuSnapshot = null;
 }, true);
 const cursorStyle = document.createElement('style');
 cursorStyle.dataset.helpraInternal = '';
 const updateCursor = (): void => {
  if (mode !== 'comment') { cursorStyle.remove(); return; }
  // Disabled controls with pointer-events:none must participate in comment hit testing.
  cursorStyle.textContent = ':disabled, [aria-disabled="true"] { pointer-events:auto!important; }';
  if (!cursorStyle.isConnected) document.head.append(cursorStyle);
 };
 const suppress = (event: Event): void => { event.preventDefault(); event.stopImmediatePropagation(); };
 const finishPan = (phase: 'end' | 'cancel', event?: PointerEvent): void => {
  const current = pan; if (!current) return;
  pan = undefined;
  lastRightDragMoved = current.button === 2 && current.moved;
  const deferredMenu = phase === 'end' && current.button === 2 && !current.moved ? pendingContextMenu : null;
  const deferredSnapshot = deferredMenu ? pendingContextSnapshot : null;
  pendingContextMenu = null;
  pendingContextSnapshot = null;
  updateCursor();
  if (current.moved) {
   const payload: PreviewPan = { phase, pointerId: current.pointerId, button: current.button, buttons: event?.buttons ?? 0, screenX: event?.screenX ?? current.screenX, screenY: event?.screenY ?? current.screenY };
   send('pan', payload);
  }
  // Release can race a removed target or browser cancellation. State is already clear.
  try { if (current.target.hasPointerCapture(current.pointerId)) current.target.releasePointerCapture(current.pointerId); } catch { /* Capture was already lost. */ }
  if (deferredMenu) {
   contextMenuSnapshot = deferredSnapshot;
   send('contextmenu', deferredMenu);
  }
 };
 document.addEventListener('pointerdown', (event) => {
  if (pan) { suppress(event); return; }
  const button = event.button;
  if ((button !== 1 && button !== 2) || !(event.buttons & (button === 1 ? 4 : 2))) return;
  suppress(event);
  if (button === 2) { lastRightDragMoved = false; pendingContextMenu = null; pendingContextSnapshot = null; }
  const target = event.target instanceof Element ? event.target : document.documentElement;
  const moved = button === 1;
  pan = { pointerId: event.pointerId, button, target, startX: event.screenX, startY: event.screenY, screenX: event.screenX, screenY: event.screenY, moved };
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
  if (!(event.buttons & (pan.button === 1 ? 4 : 2))) { finishPan('end', event); return; }
  if (!pan.moved) {
   if (Math.hypot(event.screenX - pan.startX, event.screenY - pan.startY) <= 4) return;
   pan.moved = true;
   pendingContextMenu = null;
   pendingContextSnapshot = null;
   send('pan', { phase: 'start', pointerId: pan.pointerId, button: pan.button, buttons: event.buttons, screenX: pan.startX, screenY: pan.startY } satisfies PreviewPan);
   try { pan.target.setPointerCapture(event.pointerId); } catch { finishPan('cancel', event); return; }
  }
  pan.screenX = event.screenX; pan.screenY = event.screenY;
  send('pan', { phase: 'move', pointerId: pan.pointerId, button: pan.button, buttons: event.buttons, screenX: event.screenX, screenY: event.screenY } satisfies PreviewPan);
 }, true);
 document.addEventListener('pointerup', (event) => { if (!pan) return; suppress(event); if (event.pointerId === pan.pointerId) finishPan('end', event); }, true);
 document.addEventListener('pointercancel', (event) => { if (!pan) return; suppress(event); if (event.pointerId === pan.pointerId) finishPan('cancel', event); }, true);
 document.addEventListener('lostpointercapture', (event) => { if (event.pointerId === pan?.pointerId) finishPan('cancel', event); }, true);
 for (const type of ['mousedown', 'mousemove', 'mouseup', 'click', 'dragstart']) document.addEventListener(type, (event) => { if (pan) suppress(event); }, true);
 document.addEventListener('contextmenu', (event) => {
  suppress(event);
  const target = event.target instanceof HTMLElement ? event.target : null;
  const isTextControl = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
  const editableTarget = Boolean(target && (isTextControl || target.isContentEditable));
  const menuId = crypto.randomUUID();
  const selectionStart = isTextControl ? (target.selectionStart ?? target.value.length) : 0;
  const selectionEnd = isTextControl ? (target.selectionEnd ?? target.value.length) : 0;
  const domSelection = !isTextControl ? window.getSelection?.() : null;
  const domRange = domSelection && domSelection.rangeCount > 0 ? domSelection.getRangeAt(0) : null;
  const range = domRange
   ? { startContainer: domRange.startContainer, startOffset: domRange.startOffset, endContainer: domRange.endContainer, endOffset: domRange.endOffset }
   : undefined;
  const rawSelectedText = isTextControl
   ? target.value.slice(selectionStart, selectionEnd)
   : String(domSelection ?? '');
  const selectionTruncated = rawSelectedText.length > MAX_MENU_SELECTION_CHARS;
  const selectedText = selectionTruncated ? rawSelectedText.slice(0, MAX_MENU_SELECTION_CHARS) : rawSelectedText;
  const snapshot = editableTarget && target
   ? { menuId, target, isTextControl, selectionStart, selectionEnd, ...(range ? { range } : {}), selectedText, truncated: selectionTruncated }
   : null;
  const payload = {
   clientX: event.clientX,
   clientY: event.clientY,
   editableTarget,
   selectedText,
   menuId,
   ...(editableTarget ? {
    editableReadOnly: isTextControl ? (target.readOnly || target.disabled) : !target?.isContentEditable,
    editableHasSelection: rawSelectedText.length > 0,
    ...(selectionTruncated ? { selectionTruncated: true } : {}),
   } : {}),
  };
  if (pan) {
   if (!pan.moved && pan.button === 2) {
    pendingContextMenu = payload;
    pendingContextSnapshot = snapshot;
   }
   return;
  }
  if (lastRightDragMoved) { lastRightDragMoved = false; return; }
  contextMenuSnapshot = snapshot;
  send('contextmenu', payload);
 }, true);
 document.addEventListener('auxclick', (event) => { if (event.button === 1 || event.button === 2) suppress(event); }, true);
 document.addEventListener('wheel', (event) => {
  if (mode === 'view' && !event.ctrlKey && !event.metaKey) return;
  suppress(event);
  if (pan) return;
  const deltaMode = event.deltaMode;
  if (deltaMode !== 0 && deltaMode !== 1 && deltaMode !== 2) return;
  send('wheel', { deltaX: event.deltaX, deltaY: event.deltaY, deltaMode, clientX: event.clientX, clientY: event.clientY, screenX: event.screenX, screenY: event.screenY, ctrlKey: event.ctrlKey, metaKey: event.metaKey } satisfies PreviewWheel);
 }, { capture: true, passive: false });
 for (const type of ['blur', 'pagehide']) addEventListener(type, () => {
  finishPan('cancel');
 });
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
   overlay = document.createElement('div'); overlay.dataset.helpraInternal = ''; overlay.popover = 'manual'; overlay.id = `helpra-selection-${crypto.randomUUID()}`;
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
 let dom = makeDom(options.sources, byteLimit, delivery.observe);
 const inspect = () => dom.inspect();
 const lengthProbe = makeLengthProbe();
 const cssSources = watchStylesheets(() => { if (delivery.lazy) delivery.schedule('resize'); });
 const spacing = makeSpacing(() => dom, delivery, () => selected, () => mode === 'inspect', send);
 const select = (el: Element | null) => { spacing.clear(); selected = el; highlight(el); };
 const revokeStatus = () => {
  leaving = true;
  if (statusRequestId !== null) send('preview-loading', { requestId: statusRequestId });
  statusRequestId = null;
 };
 // A preview can initiate navigation without changing its host iframe's src.
 addEventListener('beforeunload', revokeStatus);
 addEventListener('pagehide', () => {
  revokeStatus();
  delivery.stop(); select(null);
  dom = makeDom(options.sources, byteLimit, delivery.observe);
 });
 addEventListener('scroll', () => { updateHighlight(); delivery.schedule('scroll'); send('interaction-state', { mode, scroll: { x: scrollX, y: scrollY } }); }, { passive: true, capture: true });
 addEventListener('resize', () => delivery.schedule('resize'));
 const matches = (id: string, instance?: string) => Array.from(document.querySelectorAll('[data-design-id]')).filter(el => el.getAttribute('data-design-id') === id && (instance === undefined || el.closest('[data-design-instance]')?.getAttribute('data-design-instance') === instance));
 const validId = (value: unknown): value is string => typeof value === 'string' && value.length <= 200 && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(value);
 const exactKeys = (value: Record<string, unknown>, keys: string[]): boolean => Object.keys(value).every((key) => keys.includes(key)) && keys.every((key) => key in value);
 const transitions = makeTransitions(() => mode, () => Boolean(pan), validId);
 addEventListener('message', (event: MessageEvent<unknown>) => {
  if (event.source !== parent || event.origin !== options.controlOrigin || !event.data || typeof event.data !== 'object') return;
  const value = event.data as Record<string, unknown>;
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
  if (value.type === 'query-preview-status' && exactKeys(data, ['requestId']) && validId(data.requestId)) {
   // A new document may receive work queued for the previous one while deferred scripts still run.
   if (leaving || document.readyState !== 'complete') {
    send('preview-loading', { requestId: data.requestId });
    return;
   }
   statusRequestId = data.requestId;
   publishStatus();
  } else if (value.type === 'mode' && exactKeys(data, ['mode']) && typeof data.mode === 'string' && ['view', 'inspect', 'comment'].includes(data.mode)) {
   spacing.clear();
   if (mode !== data.mode) { mode = data.mode; updateCursor(); highlight(highlighted); transitions.syncMode(); } send('interaction-state', { mode, scroll: { x: scrollX, y: scrollY } });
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
  } else if (value.type === 'enable-lazy-tree' && exactKeys(data, ['requestId']) && validId(data.requestId)) delivery.enable(data.requestId);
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
   const nodes = delivery.lazy ? elements.flatMap(el => dom.eligible(el) ? dom.single(el) ?? [] : []) :
    inspect().filter(node => node.nodeId === data.nodeId && (data.instanceId === undefined || node.instanceId === data.instanceId));
   if (value.type === 'query-rect' && typeof data.requestId === 'string') send('rect', { requestId: data.requestId, status: nodes.length === 1 ? 'exact' : nodes.length === 0 ? 'missing' : 'ambiguous', ...(nodes.length === 1 ? { rect: nodes[0]?.rect } : {}) });
   else if (nodes.length === 1 && nodes[0]) {
    const target = delivery.lazy ? dom.resolve(nodes[0].id) : elements.find(el => dom.eligible(el) && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0);
    select(target ?? null); send('selection', { node: nodes[0], ...selectionExtras(target ?? null) });
   }
  } else if (value.type === 'edit-action' && exactKeys(data, ['action', ...(data.text !== undefined ? ['text'] : []), ...(data.menuId !== undefined ? ['menuId'] : [])]) && (data.action === 'cut' || data.action === 'copy' || data.action === 'paste' || data.action === 'selectAll') && (data.text === undefined || (typeof data.text === 'string' && data.text.length <= MAX_MENU_SELECTION_CHARS)) && (data.menuId === undefined || validId(data.menuId))) {
   const snap = contextMenuSnapshot;
   if (data.menuId !== undefined && (!snap || snap.menuId !== data.menuId || !snap.target.isConnected)) {
    return;
   }
   const target = snap && snap.target.isConnected ? snap.target : (document.activeElement instanceof HTMLElement ? document.activeElement : null);
   if (target) {
    target.focus();
    const isTextControl = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
    if (data.action === 'selectAll') {
     if (isTextControl) target.select();
     else document.execCommand('selectAll');
    } else if (data.action === 'copy') {
     document.execCommand('copy');
    } else if (data.action === 'cut') {
     if (snap?.truncated) return;
     if (isTextControl && !target.readOnly && !target.disabled) {
      const start = target.selectionStart ?? 0, end = target.selectionEnd ?? 0;
      const currentSelected = target.value.slice(start, end);
      const matchesSnapshot = !snap || (start === snap.selectionStart && end === snap.selectionEnd && currentSelected === snap.selectedText);
      if (end > start && matchesSnapshot) {
       const proto = target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
       Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(target, target.value.slice(0, start) + target.value.slice(end));
       target.setSelectionRange(start, start);
       target.dispatchEvent(new Event('input', { bubbles: true }));
       contextMenuSnapshot = null;
      }
     } else if (target.isContentEditable) {
      const sel = window.getSelection?.();
      const cur = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
      const matchesRange = !snap || (
       Boolean(snap.range && cur) &&
       cur?.startContainer === snap.range?.startContainer &&
       cur?.startOffset === snap.range?.startOffset &&
       cur?.endContainer === snap.range?.endContainer &&
       cur?.endOffset === snap.range?.endOffset &&
       String(sel ?? '') === snap.selectedText
      );
      if (matchesRange) {
       document.execCommand('delete');
       contextMenuSnapshot = null;
      }
     }
    } else if (data.action === 'paste') {
     if (typeof data.text === 'string') {
      if (data.text.length === 0) {
       contextMenuSnapshot = null;
       return;
      }
      if (isTextControl && !target.readOnly && !target.disabled) {
       const len = target.value.length;
       const start = Math.min(snap ? snap.selectionStart : (target.selectionStart ?? len), len);
       const end = Math.min(Math.max(start, snap ? snap.selectionEnd : (target.selectionEnd ?? len)), len);
       const proto = target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
       Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(target, target.value.slice(0, start) + data.text + target.value.slice(end));
       const caret = start + data.text.length;
       target.setSelectionRange(caret, caret);
       target.dispatchEvent(new Event('input', { bubbles: true }));
       contextMenuSnapshot = null;
      } else {
       document.execCommand('insertText', false, data.text);
       contextMenuSnapshot = null;
      }
     } else {
      document.execCommand('paste');
      contextMenuSnapshot = null;
     }
    }
   }
  } else if (value.type === 'set-scenario' && exactKeys(data, ['scenario']) && typeof data.scenario === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(data.scenario)) send('diagnostic', { code: 'scenario_requires_render', message: 'Choose the scenario through a new render request.', severity: 'warning' });
 });
 delivery.start();
 document.addEventListener('click', (event) => {
  if (!(event.target instanceof Element)) return;
  if (mode === 'view') {
   const hit = transitions.resolve(event.target);
   if (hit) {
    event.preventDefault(); event.stopImmediatePropagation();
    transitions.hideTooltip(); transitions.hideHotspots();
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
    transitions.hideTooltip();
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
 document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) {
   if (mode === 'view') {
    // Snapshot open overlays before handlers and native dismissal can close them.
    const roots = [document, ...event.composedPath().filter(target => target instanceof ShadowRoot)];
    if (roots.some(root => root.querySelector('dialog[open], :modal, :popover-open:not([data-helpra-internal])') ||
     Array.from(root.querySelectorAll(':is([role="dialog"], [role="alertdialog"]):not(dialog)')).some(
      dialog => dialog.checkVisibility({ visibilityProperty: true })
     ))) return;
    // Preview key handlers, including window listeners, can still prevent this key.
    setTimeout(() => {
     if (!event.defaultPrevented) send('cancel-comment', {});
    }, 0);
    return;
   }
   // The editor owns the current tool even while its mode message is in flight.
   if (mode === 'comment') suppress(event);
   send('cancel-comment', {});
   return;
  }
  if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === 'ArrowLeft' && !event.isComposing) {
   const target = event.target instanceof Element ? event.target : null;
   if (!target?.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]')) {
    event.preventDefault();
    send('navigate-back', {});
    return;
   }
  }
  if (mode === 'view' || !selected || event.key !== 'ArrowUp' || !event.altKey) return;
  event.preventDefault(); select(selected.parentElement); if (selected) send('selection', { node: identify(selected) });
 }, true);
 Object.defineProperty(window, '__HELPRA_DESIGN_INSPECT__', { value: inspect, writable: false, configurable: false });
 const ready = async (): Promise<void> => {
  const mount = dom;
  const fonts = document.fonts;
  await fonts?.ready;
  const decoded = await Promise.all(Array.from(document.images).map((img) => img.decode().then(() => true).catch(() => false)));
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  const fontsComplete = Boolean(fonts) && Array.from(fonts).every((font) => font.status !== 'error');
  const state = window as unknown as { __HELPRA_SCENARIO_READY__?: boolean | Promise<unknown> };
  let scenarioReady: boolean;
  try { const supplied = state.__HELPRA_SCENARIO_READY__ !== undefined; const value = await Promise.race([Promise.resolve(state.__HELPRA_SCENARIO_READY__), new Promise((resolve) => setTimeout(() => resolve(false), 5000))]); scenarioReady = supplied && value !== false; } catch { scenarioReady = false; }
  if (mount !== dom) return;
  const complete = fontsComplete && decoded.every(Boolean) && scenarioReady;
  if (!complete) {
   const reasons = [];
   if (!fontsComplete) reasons.push('Шрифты макета не загрузились.');
   if (decoded.includes(false)) reasons.push('Не удалось загрузить изображения макета.');
   if (!scenarioReady) reasons.push('Сценарий макета не подтвердил готовность.');
   send('diagnostic', { code: 'preview_readiness_incomplete', severity: 'warning', message: reasons.join(' ') });
  }
  send('ready', { scenario: options.scenario, complete, scroll: { x: scrollX, y: scrollY } });
 };
 const documentReady = () => { delivery.attachBody(); void ready(); };
 addEventListener('pageshow', event => { if (event.persisted) { leaving = false; delivery.start(); documentReady(); } });
 if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', documentReady, { once: true }); else documentReady();
}

/** The public artboards run the same SDK from their bundled, isolated documents. */
export function installPreviewRuntime(options: RuntimeOptions): void {
 installRuntime(options, createRuntimeDom, createTreeDelivery, createSpacing, createRuntimeTransitions, createLengthProbe, observeStylesheets, inspectNodeStyles, readAuthoredStyles, cssComponents, inspectedStylePropertySchema.options, QUERY_TREE_MAX_BYTES);
}

export function runtimeScript({ archiveWorkspaceNavigation, ...options }: RuntimeOptions): string {
 const args = [JSON.stringify(options).replaceAll('<', '\\u003c'), createRuntimeDom.toString(), createTreeDelivery.toString(), createSpacing.toString(), createRuntimeTransitions.toString(), createLengthProbe.toString(), observeStylesheets.toString(), inspectNodeStyles.toString(), readAuthoredStyles.toString(), cssComponents.toString(), JSON.stringify(inspectedStylePropertySchema.options), QUERY_TREE_MAX_BYTES];
 const navigation = archiveWorkspaceNavigation ? `(${installArchiveWorkspaceNavigation.toString()})();` : '';
 return `(()=>{const __name=(target,value)=>Object.defineProperty(target,"name",{value,configurable:true});(${installRuntime.toString()})(${args.join(',')});${navigation}})()`;
}
