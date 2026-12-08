import type { createCaptureCssSyntax } from './runtime-capture-css-syntax.js';

type TreeScope = Document | ShadowRoot;
export type SvgAnimatedProperty = { value: string; colorAnimation?: { name: string; progress: number } };

/** Collect local definitions and keep their namespaces when the snapshot flattens shadow roots. */
export function createCaptureSvg(syntax: ReturnType<typeof createCaptureCssSyntax>, nodeBudget: number) {
  const scopes = new Map<TreeScope, ReturnType<typeof collectReferences>>();
  const shadowIds = new Map<ShadowRoot, Map<string, string>>();
  let nextId = 0;

  function scopeOf(element: Element) {
    const root = element.getRootNode();
    return root instanceof Document || root instanceof ShadowRoot ? root : undefined;
  }

  function fragmentId(fragment: string) {
    const name = fragment.slice(1);
    try { return decodeURIComponent(name); } catch { return name; }
  }

  function idInScope(root: TreeScope | undefined, id: string): string {
    if (!(root instanceof ShadowRoot)) return id;
    const ids = shadowIds.get(root) ?? new Map<string, string>();
    shadowIds.set(root, ids);
    const existing = ids.get(id);
    if (existing) return existing;
    let unique: string;
    do { unique = `helpra-snapshot-svg-${nextId++}`; } while (document.getElementById(unique));
    ids.set(id, unique);
    return unique;
  }

  function renameId(element: Element, id: string) {
    return idInScope(scopeOf(element), id);
  }

  function rewriteFragment(root: TreeScope | undefined, fragment: string) {
    return root instanceof ShadowRoot ? '#' + idInScope(root, fragmentId(fragment)) : fragment;
  }

  function localHref(element: SVGElement) {
    const href = element.getAttribute('href') ?? element.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
    return href?.startsWith('#') ? href : undefined;
  }

  function collectReferences(root: TreeScope) {
    const templates = new Set<SVGElement>();
    const definitions = new Set<SVGElement>();
    const paths = new Set<Element>();
    const queue: SVGElement[] = [];
    const visited = new Set<SVGElement>();
    const paintReferences = ['fill', 'stroke', 'clip-path', 'filter', 'mask-image', 'marker-start', 'marker-mid', 'marker-end'];

    function add(fragment: string, template: boolean) {
      const target = root.getElementById(fragmentId(fragment));
      if (!(target instanceof SVGElement)) return;
      if (template) templates.add(target);
      if (definitions.has(target)) return;
      definitions.add(target);
      queue.push(target);
      for (let ancestor = target.parentElement; ancestor && !paths.has(ancestor); ancestor = ancestor.parentElement) paths.add(ancestor);
    }

    function readPaint(value: string) {
      syntax.rewriteLocalUrls(value, fragment => { add(fragment, false); return fragment; });
    }

    function follow(element: SVGElement) {
      if (visited.has(element)) return;
      visited.add(element);
      if (visited.size > nodeBudget) throw new Error('Preview snapshot exceeds the node budget');
      const href = localHref(element);
      if (href && element.localName !== 'a') add(href, element instanceof SVGUseElement);
      for (const attribute of element.attributes) readPaint(attribute.value);
      const style = getComputedStyle(element);
      for (const name of paintReferences) readPaint(style.getPropertyValue(name));
    }

    for (const use of root.querySelectorAll('use')) {
      if (use instanceof SVGUseElement && use.getClientRects().length) follow(use);
    }
    for (const target of queue) {
      follow(target);
      const walker = document.createTreeWalker(target, NodeFilter.SHOW_ELEMENT);
      for (let child = walker.nextNode(); child; child = walker.nextNode()) {
        if (child instanceof SVGElement) follow(child);
      }
    }
    return { templates, definitions, paths };
  }

  function referencesFor(node: Element) {
    const root = scopeOf(node);
    if (!root) return;
    const known = scopes.get(root);
    if (known) return known;
    const references = collectReferences(root);
    scopes.set(root, references);
    return references;
  }

  function animatedPaint(node: SVGElement, computed: CSSStyleDeclaration) {
    const paint = new Map<string, SvgAnimatedProperty>();
    for (const animation of node.getAnimations()) {
      const effect = animation.effect;
      if (!(effect instanceof KeyframeEffect) || effect.target !== node || effect.pseudoElement) continue;
      const { progress } = effect.getComputedTiming();
      if (typeof progress !== 'number') continue;
      const frames = effect.getKeyframes();
      const properties = new Set(frames.flatMap(frame => Object.keys(frame)));
      for (const name of properties) {
        const property = name.startsWith('--') ? name : name.replace(/[A-Z]/g, char => '-' + char.toLowerCase());
        const value = computed.getPropertyValue(property);
        if (!value) continue;
        const colorAnimation = animation instanceof CSSAnimation && value === computed.color
          ? { name: animation.animationName, progress } : undefined;
        paint.set(property, { value, ...(colorAnimation && { colorAnimation }) });
      }
    }
    return paint;
  }

  function rewriteUrls(source: Element, css: string) {
    const root = scopeOf(source);
    return root instanceof ShadowRoot ? syntax.rewriteLocalUrls(css, fragment => rewriteFragment(root, fragment)) : css;
  }

  return {
    referencesFor, renameId, animatedPaint,
    rewriteHref: (source: Element, href: string) => rewriteFragment(scopeOf(source), href),
    rewriteUrls,
    rewriteRule: (root: TreeScope, selector: string) => root instanceof ShadowRoot
      ? syntax.rewriteSelectorIds(selector, id => idInScope(root, id)) : selector,
  };
}
