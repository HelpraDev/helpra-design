import type { TreeDirty } from '../contracts/render.js';

type Reason = TreeDirty['reason'];
/** Serialized alongside the SDK. Legacy delivery is the default for every mount. */
export function createTreeDelivery(send: (type: string, payload: unknown) => void, publish: () => void, update: () => void) {
 let lazy = false, generation = 0, tracking = false, bodyAttached = false;
 let frame: number | undefined, pending: Reason | undefined;
 let initialTimer: number | undefined;
 const cancel = () => {
  clearTimeout(initialTimer); initialTimer = undefined;
  if (frame !== undefined) cancelAnimationFrame(frame);
  frame = undefined;
 };
 const flush = () => {
  cancel();
  const reason = pending;
  pending = undefined;
  if (!reason) return;
  update();
  if (lazy) send('tree-dirty', { generation: ++generation, reason });
  else publish();
 };
 const schedule = (reason: Reason) => {
  if (!tracking || (!lazy && !bodyAttached)) return;
  pending ??= reason;
  if (initialTimer === undefined) frame ??= requestAnimationFrame(flush);
 };
 const internal = (node: Node) => Boolean((node instanceof Element ? node : node.parentElement)?.closest('[data-helpra-internal]'));
 const changed = (records: MutationRecord[]) => records.some(record => !internal(record.target) &&
  (record.type !== 'childList' || [...record.addedNodes, ...record.removedNodes].some(node => !internal(node))));
 const mutations = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(records => { if (changed(records)) schedule('mutation'); });
 // Enroll inspected elements as the query visits them, including hidden elements.
 // The idle document and subsequent mutation callbacks never enumerate a subtree.
 let sizes = new WeakMap<Element, DOMRect>();
 const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(entries => {
  for (const { target } of entries) {
   if (!target.isConnected || internal(target)) {
    resize?.unobserve(target); sizes.delete(target);
   } else if (target === document.body || target === document.documentElement) {
    schedule('resize');
   } else {
    const box = target.getBoundingClientRect(), before = sizes.get(target);
    if (before && (before.width !== box.width || before.height !== box.height || before.top !== box.top || before.left !== box.left)) schedule('resize');
    sizes.set(target, box);
   }
  }
 });
 const observe = (el: Element, box: DOMRect) => {
  if (!sizes.has(el)) resize?.observe(el, { box: 'border-box' });
  sizes.set(el, box);
 };
 // Chromium also reports visible elements moving without changing size.
 // This covers positional shifts before a consumer has requested any rows.
 const shifted = (entries: PerformanceEntry[]) => entries.some(entry => {
  const { sources } = entry as PerformanceEntry & { sources?: { node: Node | null }[] };
  return sources?.some(({ node }) => node && document.body?.contains(node) && !internal(node));
 });
 const shifts = globalThis.PerformanceObserver?.supportedEntryTypes?.includes('layout-shift')
  ? new PerformanceObserver(list => { if (shifted(list.getEntries())) schedule('resize'); }) : undefined;
 const resourceLayout = (event: Event) => {
  if (event.target instanceof Element && !internal(event.target)) schedule('resize');
 };
 const fontLayout = () => schedule('resize');
 const start = () => {
  if (tracking) return;
  tracking = true;
  send('inspection-ready', { generation });
  // A rendering frame can finish before the parent processes the offer.
  // Bound the grace period for a silent v1 editor. Explicit queries stay immediate.
  initialTimer = window.setTimeout(() => {
   initialTimer = undefined;
   if (bodyAttached) schedule('resize');
  }, 200);
  if (document.documentElement) {
   mutations?.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
   resize?.observe(document.documentElement);
  }
  shifts?.observe({ type: 'layout-shift' });
  for (const type of ['load', 'error', 'loadedmetadata']) document.addEventListener(type, resourceLayout, true);
  for (const type of ['loadingdone', 'loadingerror']) document.fonts?.addEventListener(type, fontLayout);
 };
 const attachBody = () => {
  if (bodyAttached || !document.body) return;
  bodyAttached = true;
  resize?.observe(document.body);
  if (!lazy) schedule('resize');
 };
 const stop = () => {
  cancel(); mutations?.disconnect(); resize?.disconnect(); shifts?.disconnect();
  for (const type of ['load', 'error', 'loadedmetadata']) document.removeEventListener(type, resourceLayout, true);
  for (const type of ['loadingdone', 'loadingerror']) document.fonts?.removeEventListener(type, fontLayout);
  sizes = new WeakMap();
  tracking = false; bodyAttached = false; pending = undefined; lazy = false; generation = 0;
 };
 const beforeCommand = () => {
  if (!lazy) return;
  if (changed(mutations?.takeRecords() ?? [])) pending ??= 'mutation';
  if (shifts && shifted(shifts.takeRecords())) pending ??= 'resize';
  flush();
 };
 const enable = (requestId: string) => {
  if (!lazy) {
   cancel(); mutations?.takeRecords(); pending = undefined; lazy = true;
  }
  send('lazy-tree-enabled', { requestId, generation });
 };
 return { start, attachBody, stop, beforeCommand, enable, schedule, observe, get lazy() { return lazy; }, get generation() { return generation; } };
}
