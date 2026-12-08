import type { DomNode, QueryTreeResponse, SourceLocation } from '../contracts/render.js';

/** Passed by value into the serialized preview SDK. All state belongs to this document. */
export function createRuntimeDom(sources: Record<string, SourceLocation>, byteLimit: number, observe: (el: Element, box: DOMRect) => void, createId: () => string) {
 const prefix = 'dom:' + createId() + ':';
 const ids = new WeakMap<Element, string>(), elements = new Map<string, WeakRef<Element>>();
 const collected = new FinalizationRegistry<string>(id => elements.delete(id));
 let serial = 0;
 const internal = (el: Element) => Boolean(el.closest('[data-helpra-internal]'));
 const eligible = (el: Element) => !['script', 'style', 'link'].includes(el.localName.toLowerCase()) && !internal(el);
 const handle = (el: Element): string => {
  const existing = ids.get(el);
  if (existing) return existing;
  const id = prefix + serial++;
  ids.set(el, id); elements.set(id, new WeakRef(el)); collected.register(el, id);
  return id;
 };
 const resolve = (id: string) => {
  const el = elements.get(id)?.deref();
  return el && document.body?.contains(el) && eligible(el) ? el : null;
 };
 const project = (el: Element, id: string, parentId?: string, bounded = false): DomNode | null => {
  const box = el.getBoundingClientRect();
  observe(el, box);
  if (box.width <= 0 || box.height <= 0) return null;
  const nodeId = el.getAttribute('data-design-id') ?? undefined;
  const component = el.closest('[data-component-id]');
  const source = nodeId && Object.hasOwn(sources, nodeId) ? sources[nodeId] : undefined;
  const direct = Array.from(el.childNodes).filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent ?? '').join('').trim();
  const ownText = direct.slice(0, 500).replace(/[\uD800-\uDBFF]$/, '');
  const tokenText = (el.getAttribute('data-design-tokens') ?? '').trim();
  return { id, parentId, nodeId, instanceId: el.closest('[data-design-instance]')?.getAttribute('data-design-instance') ?? undefined,
   componentId: component?.getAttribute('data-component-id') ?? undefined, variant: component?.getAttribute('data-component-variant') ?? undefined,
   tag: el.tagName.toLowerCase(), text: (el.textContent ?? '').trim().slice(0, 500), ownText, ownTextTruncated: ownText.length < direct.length,
   rect: { x: box.x + scrollX, y: box.y + scrollY, width: box.width, height: box.height }, source, mapping: source ? 'explicit' : 'unknown',
   tokens: tokenText ? tokenText.split(/\s+/, bounded ? 33 : undefined) : [] };
 };
 const inspect = (): DomNode[] => {
  const list = Array.from(document.body?.querySelectorAll('*') ?? []).filter(eligible).slice(0, 10000);
  const legacyIds = new Map(list.map((el, i) => [el, 'dom:' + i]));
  return list.flatMap(el => project(el, legacyIds.get(el) ?? '', el.parentElement ? legacyIds.get(el.parentElement) : undefined) ?? []);
 };
 const single = (el: Element, bounded = false) => project(el, handle(el), el.parentElement && el.parentElement !== document.body ? handle(el.parentElement) : undefined, bounded);
 const identify = (el: Element, lazy: boolean) => {
  if (el === document.body || !document.body?.contains(el) || !eligible(el)) return null;
  if (lazy) return single(el);
  const index = Array.from(document.body.querySelectorAll('*')).filter(eligible).indexOf(el);
  return index < 0 ? null : inspect().find(node => node.id === 'dom:' + index) ?? null;
 };
 const encoder = new TextEncoder();
 const query = (requestId: string, generation: number): QueryTreeResponse => {
  const nodes: DomNode[] = [], reply = { requestId, generation, truncated: true };
  let bytes = encoder.encode(JSON.stringify({ nodes, reply })).byteLength;
  if (!document.body) return { nodes, reply: { requestId, generation, truncated: false } };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, { acceptNode(node) {
   return eligible(node as Element) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
  } });
  for (let next = walker.nextNode(); next; next = walker.nextNode()) {
   const row = single(next as Element, true);
   if (!row) continue;
   // Source paths/hashes/lines come only from verified renderer metadata.
   if (nodes.length === 10000 || row.tag.length > 128 || [row.nodeId, row.instanceId, row.variant, row.componentId, row.source?.exportName].some(value => value && value.length > 200)
    || (row.source?.path.length ?? 0) > 1024 || row.tokens.length > 32 || row.tokens.some(token => token.length > 256)) return { nodes, reply };
   bytes += encoder.encode(JSON.stringify(row)).byteLength + (nodes.length ? 1 : 0);
   if (bytes > byteLimit) return { nodes, reply };
   nodes.push(row);
  }
  // A complete reply needs one more byte for false than a truncated reply needs for true.
  if (bytes === byteLimit) nodes.pop();
  else reply.truncated = false;
  return { nodes, reply };
 };
 // A comment draft needs only its authored target's geometry, including before lazy-tree negotiation.
 const queryRect = (matches: Element[], instanceId: string | undefined) => {
  const exact = matches.filter(el => eligible(el) && (el.closest('[data-design-instance]')?.getAttribute('data-design-instance') ?? undefined) === instanceId);
  const boxes = exact.map(el => {
   const box = el.getBoundingClientRect();
   observe(el, box);
   return box;
  }).filter(box => box.width > 0 && box.height > 0);
  const box = boxes[0];
  if (!box) return { status: 'missing' };
  if (boxes.length !== 1) return { status: 'ambiguous' };
  return { status: 'exact', rect: { x: box.x + scrollX, y: box.y + scrollY, width: box.width, height: box.height } };
 };
 return { inspect, identify, query, queryRect, handle, resolve, single, eligible };
}
