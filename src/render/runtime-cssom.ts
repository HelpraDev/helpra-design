/** Serialized into the preview. CSSOM edits do not produce DOM mutation records. */
export function observeStylesheets(invalidate: () => void) {
 // Some pending shorthand values disappear from every CSSOM serialization.
 // Keep the authored text supplied to CSSOM while the owning object is alive.
 const sources = new WeakMap<CSSStyleSheet | CSSRule | CSSStyleProperties, string>();
 const shorthands = new WeakMap<CSSStyleProperties, Map<string, string>>();
 const shorthandNames = ['padding', 'margin', 'gap', 'border-radius', 'font', 'background'];
 const remember = (owner: CSSStyleSheet | CSSRule | CSSStyleProperties, value: unknown) => {
  if (typeof value === 'string' && /var\(/i.test(value)) sources.set(owner, value);
  else sources.delete(owner);
 };
 const rememberShorthand = (style: CSSStyleProperties, property: string, raw: string) => {
  const values = shorthands.get(style) ?? new Map<string,string>();
  values.set(property, raw);
  shorthands.set(style, values);
 };
 const replaceBlock = (style: CSSStyleProperties, source: unknown) => {
  shorthands.delete(style);
  remember(style, source);
  if (!sources.has(style)) return;
  for (const property of shorthandNames) {
   const raw = style.getPropertyValue(property);
   if (/var\(/i.test(raw)) rememberShorthand(style, property, raw);
  }
 };
 const changedSheet = (sheet: StyleSheet | null) => {
  if (!sheet) return;
  const owner = sheet.ownerNode;
  if (!(owner instanceof Element && owner.hasAttribute('data-helpra-internal'))) invalidate();
 };
 const wrap = <T>(proto: T | undefined, names: string[], slot: 'value' | 'set' | 'get',
  changed?: (target: T, name: string, args: unknown[], result: unknown) => void, receiver?: (target: T) => T) => {
  if (!proto) return;
  for (const name of names) {
   const descriptor = Object.getOwnPropertyDescriptor(proto, name);
   const original = descriptor?.[slot];
   if (!descriptor?.configurable || typeof original !== 'function') continue;
   Object.defineProperty(proto, name, { ...descriptor, [slot]: function(this: T, ...args: unknown[]) {
    const target = receiver ? receiver(this) : this;
    const result: unknown = Reflect.apply(original, target, args);
    if (name === 'replace' && result instanceof Promise) return result.then(sheet => { changed?.(target, name, args, sheet); return sheet; });
    changed?.(target, name, args, result);
    return result;
   } });
  }
 };
 const inserted = (owner: CSSStyleSheet | CSSGroupingRule, text: unknown, index: unknown) => {
  if (typeof index !== 'number' || typeof text !== 'string' || !/var\(/i.test(text)) return;
  const rule = owner.cssRules[index];
  if (rule) remember(rule, text);
 };
 wrap(globalThis.CSSStyleSheet?.prototype, ['insertRule', 'deleteRule', 'replace', 'replaceSync'], 'value', (sheet, name, args, result) => {
  if (name === 'insertRule') inserted(sheet, args[0], result);
  if (name === 'replace' || name === 'replaceSync') remember(sheet, args[0]);
  changedSheet(sheet);
 });
 wrap(globalThis.StyleSheet?.prototype, ['disabled'], 'set', changedSheet);
 const ruleChanged = (rule: CSSRule) => changedSheet(rule.parentStyleSheet);
 wrap(globalThis.CSSGroupingRule?.prototype, ['insertRule', 'deleteRule'], 'value', (rule, name, args, result) => {
  if (name === 'insertRule') inserted(rule, args[0], result);
  ruleChanged(rule);
 });
 wrap(globalThis.CSSStyleRule?.prototype, ['selectorText'], 'set', ruleChanged);

 const mapGetter = <T, V>(proto: T | undefined, name: string, read: (owner: T, value: V) => V) => {
  if (!proto) return;
  const descriptor = Object.getOwnPropertyDescriptor(proto, name);
  const get = descriptor?.get;
  if (!descriptor?.configurable || !get) return;
  Object.defineProperty(proto, name, { ...descriptor, get(this: T) { return read(this, Reflect.apply(get, this, [])); } });
 };
 // MediaList has no parent pointer. Remember the owner without walking sheets or rule lists.
 const mediaOwners = new WeakMap<MediaList, StyleSheet | CSSRule>();
 const rememberMedia = (owner: StyleSheet | CSSRule, media: MediaList) => { mediaOwners.set(media, owner); return media; };
 mapGetter(globalThis.StyleSheet?.prototype, 'media', rememberMedia);
 mapGetter(globalThis.CSSMediaRule?.prototype, 'media', rememberMedia);
 mapGetter(globalThis.CSSImportRule?.prototype, 'media', rememberMedia);
 const mediaChanged = (media: MediaList) => {
  const owner = mediaOwners.get(media);
  if (owner instanceof CSSRule) ruleChanged(owner);
  else changedSheet(owner ?? null);
 };
 wrap(globalThis.MediaList?.prototype, ['mediaText'], 'set', mediaChanged);
 wrap(globalThis.MediaList?.prototype, ['appendMedium', 'deleteMedium'], 'value', mediaChanged);

 const views = new WeakMap<CSSStyleProperties, CSSStyleProperties>();
 const declarationChanged = (native: CSSStyleProperties, name: string, args: unknown[]) => {
  // Cascade lookups use the stable rule.style view returned to callers.
  const style = views.get(native) ?? native;
  if (name === 'cssText') {
   replaceBlock(style, args[0]);
  } else {
   const method = name === 'setProperty' || name === 'removeProperty';
   const key = method ? args[0] : name.replace(/[A-Z]/g, ch => '-' + ch.toLowerCase());
   const property = typeof key === 'string' ? key.toLowerCase() : '';
   const value = method ? args[1] : args[0];
   if (shorthandNames.includes(property)) {
    const raw = style.getPropertyValue(property);
    if (/var\(/i.test(raw)) {
     rememberShorthand(style, property, raw);
    } else if (raw || name === 'removeProperty' || value === '' || value === null) {
     shorthands.get(style)?.delete(property);
    }
   }
  }
  changedSheet(style.parentRule?.parentStyleSheet ?? null);
 };
 const sample = document.createElement('div').style;
 const legacyNamedProperties = Object.hasOwn(sample, 'top');
 const nativeStyles = new WeakMap<CSSStyleProperties, CSSStyleProperties>();
 const receiver = legacyNamedProperties ? (style: CSSStyleProperties) => nativeStyles.get(style) ?? style : undefined;
 const methods = ['setProperty', 'removeProperty'];
 for (const proto of new Set([globalThis.CSSStyleDeclaration?.prototype, globalThis.CSSStyleProperties?.prototype])) {
  if (!proto) continue;
  const names = Object.getOwnPropertyNames(proto);
  wrap(proto, names, 'set', declarationChanged, receiver);
  wrap(proto, methods, 'value', declarationChanged, receiver);
  if (legacyNamedProperties) {
   // Native methods and getters brand-check their receiver, including explicit .call()s.
   wrap(proto, names, 'get', undefined, receiver);
   wrap(proto, names.filter(name => name !== 'constructor' && !methods.includes(name)), 'value', undefined, receiver);
  }
 }
 // Some Chromium versions expose CSS names as writable own properties, with no
 // prototype setter to wrap. Intercept those writes only on rule declarations.
 if (legacyNamedProperties) {
  const ruleStyle = (_rule: CSSRule, style: CSSStyleProperties) => {
   let view = views.get(style);
   if (!view) {
    if (!Object.hasOwn(style, 'top')) return style;
    view = new Proxy(style, {
     set(target, key, value: unknown, receiver: CSSStyleProperties) {
      const ok = Reflect.set(target, key, value, nativeStyles.get(receiver) ?? receiver);
      if (ok && typeof key === 'string' && Object.hasOwn(sample, key)) declarationChanged(target, key, [value]);
      return ok;
     },
    });
    nativeStyles.set(view, style);
    views.set(style, view);
   }
   return view;
  };
  const marginRule = (globalThis as { CSSMarginRule?: { prototype: CSSRule } }).CSSMarginRule;
  for (const rule of [globalThis.CSSStyleRule, globalThis.CSSKeyframeRule, globalThis.CSSPageRule,
   globalThis.CSSFontFaceRule, globalThis.CSSNestedDeclarations, marginRule]) {
   mapGetter<CSSRule, CSSStyleProperties>(rule?.prototype, 'style', ruleStyle);
  }
 }

 // Attribute writes replace the whole inline block, even when both tokens compute
 // identically. Capture it before the next CSSOM edit can serialize away the shorthand.
 const inlineBlockChanged = (el: Element | null) => {
  if (el instanceof HTMLElement || el instanceof SVGElement || el instanceof MathMLElement) {
   replaceBlock(el.style, el.getAttributeNS(null, 'style'));
  }
 };
 const isStyleAttr = (attr: unknown): attr is Attr => attr instanceof Attr && attr.namespaceURI === null && attr.localName === 'style';
 wrap(Element.prototype, ['setAttribute', 'removeAttribute', 'toggleAttribute'], 'value', (el, method, [name], result) => {
  if (method === 'toggleAttribute' && result === true) return; // An existing style can be left in place.
  if (name === 'style' || (typeof name === 'string' && name.toLowerCase() === 'style' &&
   el instanceof HTMLElement && el.ownerDocument.contentType === 'text/html')) inlineBlockChanged(el);
 });
 wrap(Element.prototype, ['setAttributeNS', 'removeAttributeNS'], 'value', (el, _method, [ns, name]) => {
  if ((ns == null || ns === '') && name === 'style') inlineBlockChanged(el);
 });
 wrap(Element.prototype, ['setAttributeNode', 'setAttributeNodeNS', 'removeAttributeNode'], 'value', (el, method, [attr], result) => {
  if (isStyleAttr(attr) && (method === 'removeAttributeNode' || result !== attr)) inlineBlockChanged(el);
 });
 const attrChanged = (node: Node) => { if (isStyleAttr(node)) inlineBlockChanged(node.ownerElement); };
 wrap(Attr.prototype, ['value'], 'set', attrChanged);
 wrap(Node.prototype, ['nodeValue', 'textContent'], 'set', attrChanged);

 // A NamedNodeMap removal returns an already detached Attr.
 const attributeOwners = new WeakMap<NamedNodeMap, Element>();
 wrap(Element.prototype, ['attributes'], 'get', (el, _name, _args, attrs) => {
  if (attrs instanceof NamedNodeMap) attributeOwners.set(attrs, el);
 });
 wrap(NamedNodeMap.prototype, ['setNamedItem', 'setNamedItemNS', 'removeNamedItem', 'removeNamedItemNS'], 'value', (attrs, method, [attr], result) => {
  const changed = method.startsWith('remove') ? result : attr;
  if (result !== attr && isStyleAttr(changed)) inlineBlockChanged(attributeOwners.get(attrs) ?? null);
 });

 // Chromium exposes named CSS properties through a Web IDL named setter,
 // which bypasses setProperty. Route the inspected shorthands through the
 // same CSSOM operation so we see their values before a side is overwritten.
 const prototype = globalThis.CSSStyleDeclaration?.prototype;
 const getValue = prototype?.getPropertyValue, setValue = prototype?.setProperty;
 for (const property of shorthandNames) {
  const camel = property.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
  for (const key of new Set([property, camel])) {
   if (!prototype || key in prototype) continue;
   Object.defineProperty(prototype, key, {
    configurable: true, enumerable: true,
    get(this: CSSStyleDeclaration) { return getValue.call(this, property); },
    set(this: CSSStyleDeclaration, value: string) { setValue.call(this, property, value); },
   });
  }
 }

 // The adopted list can be edited in place as well as assigned. Keep its identity stable.
 const adopted = Object.getOwnPropertyDescriptor(Document.prototype, 'adoptedStyleSheets');
 if (!adopted?.configurable || !adopted.get || !adopted.set) return {sources, shorthands};
 const { get, set } = adopted;
 const lists = new WeakMap<CSSStyleSheet[], CSSStyleSheet[]>();
 Object.defineProperty(Document.prototype, 'adoptedStyleSheets', { ...adopted,
  get(this: Document) {
   const list: CSSStyleSheet[] = get.call(this);
   if (this !== document) return list;
   let watched = lists.get(list);
   if (!watched) {
    watched = new Proxy(list, {
     set(target, key, value: unknown) {
      const ok = Reflect.set(target, key, value);
      if (ok) invalidate();
      return ok;
     },
     defineProperty(target, key, descriptor) {
      const ok = Reflect.defineProperty(target, key, descriptor);
      if (ok) invalidate();
      return ok;
     },
     deleteProperty(target, key) {
      const ok = Reflect.deleteProperty(target, key);
      if (ok) invalidate();
      return ok;
     },
    });
    lists.set(list, watched);
   }
   return watched;
  },
  set(this: Document, value: CSSStyleSheet[]) {
   set.call(this, value);
   if (this === document) invalidate();
  },
 });
 return {sources, shorthands};
}
