import type { Rect } from '../contracts/common.js';
import type { previewCaptureCrop } from './preview-capture-geometry.js';
import type { captureStylesheetRules } from './runtime-capture-styles.js';
import type { cssComponents } from './runtime-css-values.js';
import type { CaptureCssBudget } from './capture-css-budget.js';
import type { createCaptureCssSyntax } from './runtime-capture-css-syntax.js';
import type { createCaptureSvg, SvgAnimatedProperty } from './runtime-capture-svg.js';
import type { createCaptureInlineLayout } from './runtime-capture-inline-layout.js';

type CaptureAssets = { fonts: Record<string, string>; linkedStyles: Record<string, string> };


/** Runs inside the preview. Only a bounded PNG crosses the preview channel. */
export async function capturePreviewPng(rect: Rect, scale: number, planCrop: typeof previewCaptureCrop,
  { fonts, linkedStyles }: CaptureAssets, signal: AbortSignal,
  readStylesheets: typeof captureStylesheetRules, components: typeof cssComponents, cssBudget: CaptureCssBudget,
  topLayerOrder: WeakMap<Element, number> | undefined, syntax: ReturnType<typeof createCaptureCssSyntax>,
  makeSvg: typeof createCaptureSvg, makeProgress: Parameters<typeof captureStylesheetRules>[8],
  makeInlineLayout: typeof createCaptureInlineLayout): Promise<Blob> {
  signal?.throwIfAborted();
  const viewport = { width: innerWidth, height: innerHeight };
  const crop = planCrop(rect, viewport, scale);
  if (!crop) throw new Error('Preview crop is unavailable');
  const ratio = Math.min(1, 2048 / Math.max(crop.width, crop.height));
  const width = Math.max(1, Math.round(crop.width * ratio));
  const height = Math.max(1, Math.round(crop.height * ratio));

  const snapshot = document.implementation.createHTMLDocument();
  const svgNamespace = 'http://www.w3.org/2000/svg';
  const svg = snapshot.createElementNS(svgNamespace, 'svg');
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  svg.setAttribute('viewBox', `0 0 ${crop.rect.width} ${crop.rect.height}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  const surface = snapshot.createElementNS(svgNamespace, 'foreignObject');
  surface.setAttribute('x', String(-crop.rect.x));
  surface.setAttribute('y', String(-crop.rect.y));
  surface.setAttribute('width', String(viewport.width));
  surface.setAttribute('height', String(viewport.height));
  const css = snapshot.createElement('style');
  const styles = new Map<string, string>();
  const styleRules: Array<Promise<string>> = [];
  const images = new Map<string, Promise<string>>();
  const pending: Array<Promise<void>> = [];
  const progress = new Map<HTMLProgressElement, HTMLProgressElement>();
  const contextCopies: Array<[Element, HTMLElement | SVGElement]> = [];
  const svgTemplates = new Map<SVGElement, { copy: SVGElement; paint: ReadonlyMap<string, SvgAnimatedProperty> }>();
  const svgInheritance = new Set<Element>();
  const nodeBudget = 5000;
  const svgCapture = makeSvg(syntax, nodeBudget);
  const topLayers: { order: number; element: Element; backdrop?: Element }[] = [];
  const skippedTags = new Set(['script', 'link', 'style', 'meta', 'base', 'template', 'noscript']);
  const embeddedTags = new Set(['iframe', 'object', 'embed']);
  const skippedAttributes = /^(?:on|style$|src(?:set)?$|href$|xlink:href$|autofocus$|popover$|loading$|is$|data-helpra-snapshot-)/i;
  const attributeUrls = new Set(['href', 'xlink:href']);
  const recordInlineLayout = makeInlineLayout(nodeBudget);
  let visited = 0;

  function waitForResource<T>(pending: Promise<T>): Promise<T> {
    if (!signal) return pending;
    return new Promise((resolve, reject) => {
      const abort = () => {
        signal.removeEventListener('abort', abort);
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      void pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
  }

  async function withDecodedImage<T>(src: string, use: (image: HTMLImageElement) => T, crossOrigin?: 'anonymous'): Promise<T> {
    signal?.throwIfAborted();
    const image = new Image();
    if (crossOrigin) image.crossOrigin = crossOrigin;
    try {
      // SVG decode can resolve before embedded fonts are loaded and painted.
      await waitForResource(new Promise<void>((resolve, reject) => {
        image.onload = () => resolve();
        image.onerror = () => reject(new Error('Preview image is unavailable'));
        image.src = src;
      }));
      await waitForResource(image.decode());
      signal?.throwIfAborted();
      return use(image);
    } finally {
      image.onload = null;
      image.onerror = null;
      image.removeAttribute('src');
    }
  }

  function imageData(url: string): Promise<string> {
    if (url.startsWith('data:')) return Promise.resolve(url);
    if (!url || !URL.canParse(url, document.baseURI)) return Promise.resolve('');
    const cached = images.get(url);
    if (cached) return cached;
    const load = async () => {
      const asset = new URL(url, document.baseURI);
      // Reuse only content the preview can load under its own CSP.
      if (asset.origin !== location.origin && asset.protocol !== 'blob:') return '';
      try {
        return await withDecodedImage(asset.href, image => {
          const canvas = document.createElement('canvas');
          const ratio = Math.min(1, 2048 / Math.max(image.naturalWidth, image.naturalHeight));
          canvas.width = Math.round(image.naturalWidth * ratio);
          canvas.height = Math.round(image.naturalHeight * ratio);
          canvas.getContext('2d')?.drawImage(image, 0, 0, canvas.width, canvas.height);
          return canvas.toDataURL('image/png');
        }, 'anonymous');
      } catch {
        signal?.throwIfAborted();
        return '';
      }
    };
    if (images.size >= 64) return Promise.resolve('');
    const result = load();
    images.set(url, result);
    return result;
  }

  async function inlineUrls(value: string, replace: (url: string) => Promise<string>): Promise<string> {
    const resolved = await Promise.all([...value.matchAll(syntax.urls)].map(async ([token, doubleQuoted, singleQuoted, unquoted]) => {
      const url = syntax.urlValue(doubleQuoted, singleQuoted, unquoted);
      if (url === undefined) return token;
      if (/^data:/i.test(url) || url.startsWith('#')) return token;
      const embedded = await replace(url) || 'data:,';
      const escaped = embedded.replace(/["\\\n\r\f]/g, char =>
        char === '"' || char === '\\' ? '\\' + char : `\\${char.charCodeAt(0).toString(16)} `);
      return `url("${escaped}")`;
    }));
    let index = 0;
    return value.replace(syntax.urls, token => resolved[index++] ?? token);
  }

  function copyStyle(source: Element, el: HTMLElement | SVGElement, style: CSSStyleDeclaration, pseudo = '', intrinsicInlineSize?: string) {
    const declarations: string[] = [];
    const physicalInlineSize = style.writingMode === 'horizontal-tb' ? 'width' : 'height';
    for (const name of style) {
      if (name.startsWith('--') || /^(animation|transition|view-transition|content-visibility|caret-color)/.test(name)) continue;
      const value = intrinsicInlineSize && (name === 'inline-size' || name === physicalInlineSize)
        ? intrinsicInlineSize : style.getPropertyValue(name);
      declarations.push(`${name}:${value};`);
    }
    const text = svgCapture.rewriteUrls(source, declarations.join(''));
    const key = pseudo + text;
    let className = styles.get(key);
    if (!className) {
      className = `snapshot-style-${styles.size}`;
      styles.set(key, className);
      const selector = `.${className}${pseudo}`;
      styleRules.push(inlineUrls(text, async url => url.startsWith('#') || url.startsWith('data:') ? url : imageData(url))
        .then(resolved => `${selector}{${resolved}}`));
    }
    el.classList.add(className);
  }

  function copyAttributes(node: Element, target: Element) {
    for (const attr of node.attributes) {
      if (!skippedAttributes.test(attr.name) && attr.name !== 'xmlns') {
        const value = attr.name === 'id' ? svgCapture.renameId(node, attr.value)
          : node instanceof SVGElement ? svgCapture.rewriteUrls(node, attr.value) : attr.value;
        if (attr.name === 'id' && value !== attr.value) target.setAttribute('data-helpra-snapshot-id', attr.value);
        target.setAttributeNS(attr.namespaceURI, attr.name, value);
      } else if (node instanceof SVGElement && attributeUrls.has(attr.name) && attr.value.startsWith('#')) {
        target.setAttributeNS(attr.namespaceURI, attr.name, svgCapture.rewriteHref(node, attr.value));
      }
    }
  }

  function composedParent(node: Element): Element | null {
    const parent = node.parentNode;
    return node.assignedSlot ?? node.parentElement ?? (parent instanceof ShadowRoot ? parent.host : null);
  }

  function topLayerContext(node: Element, target: HTMLElement | SVGElement): Element {
    if (!target.querySelector('progress')) return target;
    let layer = target;
    // The top layer is painted at viewport coordinates. Its progress rules still see
    // the original scope roots and query-container sizes above the popover.
    for (let parent = composedParent(node); parent && parent !== document.body && parent !== document.documentElement; parent = composedParent(parent)) {
      if (!(parent instanceof HTMLElement)) break;
      const wrapper = snapshot.createElement(parent.localName);
      copyAttributes(parent, wrapper);
      const style = getComputedStyle(parent);
      wrapper.style.containerName = style.containerName;
      if (style.containerType === 'normal') wrapper.style.display = 'contents';
      else Object.assign(wrapper.style, { position: 'absolute', left: '0', top: '0', width: style.width, height: style.height,
        boxSizing: style.boxSizing, padding: style.padding, borderWidth: style.borderWidth, borderStyle: 'solid',
        borderColor: 'transparent', writingMode: style.writingMode, containerType: style.containerType });
      contextCopies.push([parent, wrapper]);
      wrapper.append(layer);
      layer = wrapper;
    }
    return layer;
  }

  function clone(node: Node, parentStyle?: CSSStyleDeclaration, hidden = false, inDefinition = false, inTemplate = false,
    measureText = true): Node | undefined {
    if (node instanceof Text) return !hidden || inDefinition ? snapshot.createTextNode(node.data) : undefined;
    if (!(node instanceof HTMLElement || node instanceof SVGElement) || skippedTags.has(node.localName) || node.hasAttribute('data-helpra-internal')) return;
    const references = svgCapture.referencesFor(node);
    const svgTemplate = node instanceof SVGElement && (inTemplate || references?.templates.has(node) === true);
    const definition = inDefinition || (node instanceof SVGElement && references?.definitions.has(node) === true);
    if (hidden && !definition && !references?.paths.has(node)) return;
    const style = getComputedStyle(node);
    const displayNone = style.display === 'none';
    // Hidden ancestors contribute only their paths to definitions needed by visible instances.
    if (displayNone && !definition && !references?.paths.has(node)) return;
    if (++visited > nodeBudget) throw new Error('Preview snapshot exceeds the node budget');

    // Keep the layout box of a nested document without cloning its active content.
    if (embeddedTags.has(node.localName)) {
      if (!node.getClientRects().length) return;
      const box = snapshot.createElement('span');
      recordInlineLayout(node, style, undefined, false, parentStyle);
      copyStyle(node, box, style);
      if (style.display === 'inline') box.style.display = 'inline-block';
      return box;
    }

    const clonedTag = node instanceof HTMLSlotElement ? 'span' : node.localName;
    const target = snapshot.createElementNS(node.namespaceURI, clonedTag);
    if (!(target instanceof HTMLElement || target instanceof SVGElement)) return;
    copyAttributes(node, target);
    contextCopies.push([node, target]);
    if (svgTemplate && !inTemplate) {
      const parent = composedParent(node);
      if (parent) svgInheritance.add(parent);
    }
    if (node instanceof SVGUseElement && !svgTemplate) svgInheritance.add(node);
    let generatedInFlow = false;
    for (const pseudo of ['::before', '::after']) {
      const generated = getComputedStyle(node, pseudo);
      if (generated.content !== 'none' && generated.content !== 'normal') {
        generatedInFlow ||= generated.display !== 'none' && generated.position !== 'absolute' && generated.position !== 'fixed';
        copyStyle(node, target, generated, pseudo);
      }
    }
    if (node instanceof HTMLImageElement) {
      pending.push(imageData(node.currentSrc || node.src).then(url => { if (url) target.setAttribute('src', url); }));
    }
    if (node instanceof SVGImageElement) {
      pending.push(imageData(node.href.baseVal).then(url => { if (url) target.setAttribute('href', url); }));
    }
    if (node instanceof HTMLCanvasElement || node instanceof HTMLVideoElement) {
      const canvas = document.createElement('canvas');
      canvas.width = Math.min(2048, node.clientWidth);
      canvas.height = Math.min(2048, node.clientHeight);
      try {
        canvas.getContext('2d')?.drawImage(node, 0, 0, canvas.width, canvas.height);
        target.style.backgroundImage = `url(${canvas.toDataURL()})`;
        target.style.backgroundSize = '100% 100%';
      } catch { /* The source surface cannot be read in this origin. */ }
    }
    if (node instanceof HTMLInputElement) {
      target.setAttribute('value', ['password', 'file'].includes(node.type) ? '' : node.value);
      target.toggleAttribute('checked', node.checked);
    }
    if (node instanceof HTMLOptionElement) target.toggleAttribute('selected', node.selected);
    if (node instanceof HTMLProgressElement && target instanceof HTMLProgressElement) progress.set(node, target);
    const topLayer: (typeof topLayers)[number] | undefined = node.matches(':popover-open, :modal')
      ? { order: topLayerOrder?.get(node) ?? 0, element: target } : undefined;
    // Reserve the entry before its descendants for layers opened before tracking began.
    if (topLayer) topLayers.push(topLayer);
    const measureChildren = measureText && !hidden && !displayNone && style.contentVisibility !== 'hidden' &&
      (style.contentVisibility !== 'auto' || node.checkVisibility?.({ contentVisibilityAuto: true }) !== false);
    const capturedChildren: Node[] | undefined = measureChildren ? [] : undefined;
    if (node instanceof HTMLTextAreaElement) target.textContent = node.value;
    else {
      const nodes = node instanceof HTMLSlotElement ? node.assignedNodes({ flatten: true }) : node.shadowRoot?.childNodes;
      for (const child of nodes?.length ? nodes : node.childNodes) {
        const copy = clone(child, style.display === 'contents' ? parentStyle : style, hidden || displayNone, definition, svgTemplate, measureChildren);
        if (copy) {
          target.append(copy);
          capturedChildren?.push(child);
        }
      }
    }
    // A use instance inherits from its host. The sprite's computed style would
    // turn inherited paint into explicit declarations on every instance.
    const intrinsic = recordInlineLayout(node, style, capturedChildren, generatedInFlow, parentStyle);
    if (svgTemplate && target instanceof SVGElement) svgTemplates.set(node, { copy: target, paint: svgCapture.animatedPaint(node, style) });
    else copyStyle(node, target, style, '', intrinsic);
    if (topLayer) {
      const bounds = node.getBoundingClientRect();
      const backdrop = getComputedStyle(node, '::backdrop');
      if (backdrop.backgroundColor !== 'rgba(0, 0, 0, 0)' || backdrop.backgroundImage !== 'none' || backdrop.backdropFilter !== 'none') {
        const layer = snapshot.createElement('div');
        copyStyle(node, layer, backdrop);
        Object.assign(layer.style, { position: 'fixed', inset: '0', zIndex: '2147483647' });
        topLayer.backdrop = layer;
      }
      Object.assign(target.style, { position: 'fixed', inset: 'auto', left: `${bounds.x}px`, top: `${bounds.y}px`,
        margin: '0', transform: 'none', zIndex: '2147483647' });
      topLayer.element = topLayerContext(node, target);
      return;
    }
    if (node instanceof HTMLElement && node !== document.scrollingElement && node !== document.body && (node.scrollLeft || node.scrollTop)) {
      target.style.overflow = 'clip';
      for (const child of target.children) {
        if (child instanceof HTMLElement || child instanceof SVGElement) {
          child.style.translate = `${-node.scrollLeft}px ${-node.scrollTop}px`;
        }
      }
    }
    return target;
  }

  const root = clone(document.documentElement);
  if (!(root instanceof HTMLElement)) throw new Error('Preview document is unavailable');
  root.style.overflow = 'hidden';
  const body = root.querySelector('body');
  if (body && (scrollX || scrollY)) {
    if (getComputedStyle(document.body).position === 'static') body.style.position = 'relative';
    body.style.left = `${-scrollX}px`;
    body.style.top = `${-scrollY}px`;
  }
  const snapshotBody = body ?? root;
  for (const { element, backdrop } of topLayers.sort((left, right) => left.order - right.order)) {
    if (backdrop) snapshotBody.append(backdrop);
    snapshotBody.append(element);
  }
  const stylesheetRules = readStylesheets(progress, contextCopies, linkedStyles, components,
    (css, base) => inlineUrls(css, async url => {
      if (url.startsWith('#') || url.startsWith('data:')) return url;
      return URL.canParse(url, base) ? imageData(new URL(url, base).href) : '';
    }),
    (css, base) => inlineUrls(css, async url => {
      if (url.startsWith('data:')) return url;
      return URL.canParse(url, base) ? fonts[new URL(url, base).pathname] ?? '' : '';
    }), cssBudget, syntax, makeProgress, {
      templates: svgTemplates, inheritance: svgInheritance, rewriteRule: svgCapture.rewriteRule, rewriteUrls: svgCapture.rewriteUrls,
    });
  const [rules, stylesheet] = await waitForResource(Promise.all([Promise.all(styleRules), Promise.all(stylesheetRules), Promise.all(pending)]));
  signal?.throwIfAborted();
  css.textContent = [...stylesheet, ...rules].join('\n');
  root.prepend(css);
  surface.append(root);
  svg.append(surface);
  const markup = new XMLSerializer().serializeToString(svg);
  if (markup.length > 16_000_000) throw new Error('Preview snapshot exceeds the byte budget');
  const canvas = await withDecodedImage('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(markup), image => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Preview canvas is unavailable');
    context.drawImage(image, 0, 0);
    return canvas;
  });
  return waitForResource(new Promise((resolve, reject) =>
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Preview PNG is unavailable')), 'image/png')));
}
