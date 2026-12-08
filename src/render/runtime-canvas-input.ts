import type { PreviewMarquee, PreviewWheel } from '../contracts/render.js';

/** Serialized with the preview runtime. Keep its dependencies inside the function. */
export function createRuntimeCanvasInput(inspecting: () => boolean,
 selection: (action: 'all' | 'toggle') => void, suppress: (event: Event) => void,
 marquee: (event: PreviewMarquee) => void) {
 let pointerSequence: number | undefined;
 let spaceHeld = false;
 let marqueeDragSlop: number | undefined;
 // Keep the original press across preview boundaries so focus loss can still cancel it.
 let press: { startX: number; startY: number; start: PreviewMarquee } | undefined;
 let suppressDragClick = false;

 function report(phase: PreviewMarquee['phase'], event: PointerEvent): PreviewMarquee {
  const payload = { phase, pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY,
   shiftKey: event.shiftKey, occurredAt: performance.timeOrigin + event.timeStamp };
  marquee(payload);
  return payload;
 }

 function cancel() {
  if (!press) return;
  const start = press.start;
  press = undefined;
  marquee({ ...start, phase: 'cancel', startedAt: start.occurredAt, occurredAt: performance.timeOrigin + performance.now() });
 }

 window.addEventListener('blur', () => {
  if (pointerSequence !== undefined) pointerSequence++;
  spaceHeld = false;
  cancel();
 });
 window.addEventListener('pagehide', cancel);
 document.addEventListener('keyup', event => { if (event.code === 'Space') spaceHeld = false; }, true);
 document.addEventListener('pointerdown', event => {
  if (!event.isTrusted || !event.isPrimary || event.button !== 0) return;
  cancel();
  suppressDragClick = false;
  if (!inspecting() || marqueeDragSlop === undefined || spaceHeld || event.buttons !== 1) return;
  press = { startX: event.screenX, startY: event.screenY, start: report('start', event) };
 }, true);
 document.addEventListener('pointermove', event => {
  if (pointerSequence !== undefined && event.isTrusted) pointerSequence++;
  if (!event.isTrusted || !event.isPrimary || marqueeDragSlop === undefined) return;
  const started = press?.start.pointerId === event.pointerId ? press : undefined;
  if (!(event.buttons & 1)) {
   if (started) cancel();
   return;
  }
  if (started && Math.hypot(event.screenX - started.startX, event.screenY - started.startY) > marqueeDragSlop) {
   if (!suppressDragClick) document.getSelection()?.removeAllRanges();
   suppressDragClick = true;
   suppress(event);
  }
  // The first move can land in a neighboring preview. The host owns the press across documents.
  report('move', event);
 }, true);
 document.addEventListener('pointerup', event => {
  if (!event.isTrusted || !event.isPrimary || event.button !== 0 || marqueeDragSlop === undefined) return;
  if (press?.start.pointerId === event.pointerId) press = undefined;
  report('end', event);
 }, true);
 document.addEventListener('pointercancel', event => {
  if (!event.isTrusted || !event.isPrimary || marqueeDragSlop === undefined) return;
  if (press?.start.pointerId === event.pointerId) press = undefined;
  report('cancel', event);
 }, true);
 document.addEventListener('dragstart', event => { if (press) suppress(event); }, true);

 return {
  enableWheelTracking() { pointerSequence ??= 0; },
  listenForWheel(owns: (event: WheelEvent) => boolean, panning: () => boolean, send: (payload: PreviewWheel) => void) {
   document.addEventListener('wheel', event => {
    if (!owns(event)) return;
    suppress(event);
    if (panning()) return;
    const { deltaMode, deltaX, deltaY, clientX, clientY, screenX, screenY, ctrlKey, metaKey } = event;
    if (deltaMode !== 0 && deltaMode !== 1 && deltaMode !== 2) return;
    const tracking = pointerSequence !== undefined && (ctrlKey || metaKey)
     ? { pointerSequence, occurredAt: performance.timeOrigin + event.timeStamp } : {};
    send({ deltaX, deltaY, deltaMode, clientX, clientY, screenX, screenY, ctrlKey, metaKey, ...tracking });
   }, { capture: true, passive: false });
  },
  setMarqueeDragSlop(value: number | undefined) {
   marqueeDragSlop = value;
   if (value === undefined) cancel();
  },
  get spacePan() { return spaceHeld && inspecting(); },
  click(event: MouseEvent) {
   if (event.isTrusted && event.detail > 0 && suppressDragClick) {
    suppressDragClick = false;
    suppress(event);
    return 'drag';
   }
   if (!inspecting() || !event.isTrusted || !event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
   suppress(event);
   selection('toggle');
   return 'toggle';
  },
  keyDown(event: KeyboardEvent) {
   if (event.isTrusted && !event.isComposing && (event.key === 'Escape' || event.key === 'Tab')) cancel();
   if (!event.isTrusted || !inspecting() || event.isComposing || event.altKey) return false;
   if (event.target instanceof Element &&
    event.target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return false;
   const modifier = event.ctrlKey || event.metaKey;
   if (event.code === 'KeyA' && modifier && !event.shiftKey) selection('all');
   else if (event.code === 'Space' && !modifier) spaceHeld = true;
   else return false;
   suppress(event);
   return true;
  },
 };
}
