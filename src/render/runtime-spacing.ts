import type { createRuntimeDom } from './runtime-dom.js';
import type { createTreeDelivery } from './runtime-lazy.js';

export function createSpacing(readDom: () => ReturnType<typeof createRuntimeDom>, delivery: ReturnType<typeof createTreeDelivery>,
 selection: () => Element | null, inspecting: () => boolean, send: (type: string, value: unknown) => void) {
 let hovered: Element | null = null;
 const setHover = (element: Element | null) => {
  if (hovered === element) return;
  hovered = element;
  send('spacing-hover', { generation: delivery.generation, hoveredId: element ? readDom().handle(element) : null });
 };
 const clear = () => setHover(null);
 const move = (event: PointerEvent) => {
  if (!delivery.lazy || !inspecting() || !selection()?.isConnected || !event.altKey) { clear(); return; }
  const el = event.target;
  setHover(el instanceof Element && (el !== document.body || selection()?.parentElement === el) && document.body.contains(el) && readDom().eligible(el) ? el : null);
 };
 document.addEventListener('pointerover', move, true);
 document.addEventListener('pointermove', move, true);
 document.addEventListener('pointerout', event => { if (!event.relatedTarget) clear(); }, true);
 document.addEventListener('keyup', event => { if (!event.altKey) clear(); }, true);
 addEventListener('blur', clear);
 const query = (requestId: string, generation: number, selectedId: string, hoveredId: string) => {
  const reply = { requestId, generation: delivery.generation };
  const a = readDom().resolve(selectedId), b = readDom().resolve(hoveredId);
  if (generation !== delivery.generation) { send('spacing', { ...reply, status: 'stale' }); return; }
  if (!a || !b) { send('spacing', { ...reply, status: 'missing' }); return; }
  if (a !== selection() || b !== hovered) { send('spacing', { ...reply, status: 'unavailable' }); return; }
  const parent = a.parentElement === b;
  if (!parent && (a === b || a.parentElement !== b.parentElement)) { send('spacing', { ...reply, status: 'unrelated' }); return; }
  const x = a.getBoundingClientRect(), y = b.getBoundingClientRect();
  if (Math.min(x.width, x.height, y.width, y.height) <= 0) { send('spacing', { ...reply, status: 'unavailable' }); return; }
  const rect = (r: DOMRect) => ({ x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height });
  const geometry = { selectedRect: rect(x), hoveredRect: rect(y) };
  const measurement = parent ? { ...geometry, relation: 'parent', insets: { top: x.top-y.top, left: x.left-y.left, right: y.right-x.right, bottom: y.bottom-x.bottom } }
   : { ...geometry, relation: 'sibling', gapX: Math.max(0, x.left-y.right, y.left-x.right), gapY: Math.max(0, x.top-y.bottom, y.top-x.bottom) };
  send('spacing', { ...reply, selectedId, hoveredId, status: 'exact', measurement });
 };
 return { clear, query };
}
