import type { cssComponents } from './runtime-css-values.js';
import type { CaptureCssBudget } from './capture-css-budget.js';
import type { createCaptureCssSyntax } from './runtime-capture-css-syntax.js';
import type { createCaptureProgress } from './runtime-capture-progress.js';
import type { SvgAnimatedProperty } from './runtime-capture-svg.js';

type InlineDeclarations = (css: string, base: string) => Promise<string>;
type ProgressCopies = ReadonlyMap<HTMLProgressElement, HTMLProgressElement>;
type ContextCopies = ReadonlyArray<readonly [Element, HTMLElement | SVGElement]>;
type TreeScope = Document | ShadowRoot;
type SvgCopies = {
  templates: ReadonlyMap<SVGElement, { copy: SVGElement; paint: ReadonlyMap<string, SvgAnimatedProperty> }>;
  inheritance: ReadonlySet<Element>;
  rewriteRule(root: TreeScope, selector: string): string;
  rewriteUrls(source: Element, css: string): string;
};
type StylesheetTargets = { root: TreeScope; progress: Map<HTMLProgressElement, HTMLProgressElement>; svg: Map<Element, string> };
type ScopeContext = { root: Document | ShadowRoot | Element; limits: readonly Element[] };
/** Serialized into the preview to capture CSS whose cascade must run in the snapshot. */
export function captureStylesheetRules(
  progress: ProgressCopies,
  contextCopies: ContextCopies,
  linkedStyles: Record<string, string>,
  components: typeof cssComponents,
  inlineImages: InlineDeclarations,
  inlineFonts: InlineDeclarations,
  cssBudget: CaptureCssBudget,
  syntax: ReturnType<typeof createCaptureCssSyntax>,
  makeProgress: typeof createCaptureProgress,
  svg?: SvgCopies,
): Promise<string>[] {
  const progressPaint = makeProgress(syntax, inlineImages);
  const progressAttribute = 'data-helpra-snapshot-progress';
  const scopeAttribute = 'data-helpra-snapshot-scope';
  const svgAttribute = 'data-helpra-snapshot-svg';
  const svgVariables = new Set<string>();
  const styleQueries = new Set<string>();
  const scopeIds = new Map<Element, number>();
  const keyframes = new Map<Node, Map<string, CSSKeyframesRule[]>>();
  const capturedElements = new Set(contextCopies.map(([element]) => element));
  const encoder = new TextEncoder();
  const scopes = new Map<Document | ShadowRoot, StylesheetTargets>([[document, { root: document, progress: new Map(), svg: new Map() }]]);
  let nextId = 0;
  let opaqueSheets = 0;
  let remainingCss = cssBudget.totalBytes;
  function targetsFor(source: Element) {
    const root = source.getRootNode();
    if (!(root instanceof Document || root instanceof ShadowRoot)) return;
    const targets = scopes.get(root) ?? { root, progress: new Map(), svg: new Map() };
    scopes.set(root, targets);
    return targets;
  }

  for (const [source, copy] of progress) {
    targetsFor(source)?.progress.set(source, copy);
    copy.setAttribute(progressAttribute, String(nextId++));
  }
  for (const [source, { copy }] of svg?.templates ?? []) {
    const id = String(nextId++);
    targetsFor(source)?.svg.set(source, id);
    copy.setAttribute(svgAttribute, id);
    for (const attr of copy.attributes) noteSvgVariables(attr.value);
  }

  function splitSelectors(text: string): string[] {
    const selectors: string[] = [];
    let start = 0;
    for (const token of components(text)) {
      if (token.text !== ',') continue;
      selectors.push(text.slice(start, token.start).trim());
      start = token.end;
    }
    return [...selectors, text.slice(start).trim()];
  }

  function progressSelectors(selector: string, targets: ProgressCopies, contexts?: ScopeContext[]) {
    const selectors: string[] = [];
    const matches = new Map<HTMLProgressElement, HTMLProgressElement>();
    for (const branch of splitSelectors(selector)) {
      const pseudo = /::-(?:webkit-progress-(?:inner-element|bar|value)|moz-progress-bar)$/i.exec(branch);
      if (!pseudo) continue;
      const prefix = branch.slice(0, pseudo.index);
      const host = !prefix || /[\s>+~]$/.test(prefix) ? prefix + '*' : prefix;
      const candidate = `progress:is(${host})`;
      const matchedScopes = contexts?.flatMap(({ root, limits }) => {
        if (!(root instanceof Element)) return [];
        const matching = new Set(scopedMatches(root, host));
        return [{ root, limits, matching }];
      });
      for (const [source, copy] of targets) {
        let scope = '';
        if (matchedScopes) {
          const roots = matchedScopes.filter(({ matching, limits }) =>
            matching.has(source) && !limits.some(limit => limit.contains(source))).map(({ root }) => scopeMarker(root));
          if (!roots.length) continue;
          // Scope proximity is calculated only from the roots that matched in the live
          // DOM. The snapshot ancestry remains available for native container queries.
          scope = scopeSelector(roots);
        } else if (!source.matches(candidate)) continue;
        matches.set(source, copy);
        // The universal branch keeps the authored specificity after matching is frozen.
        selectors.push(`:where([${progressAttribute}="${copy.getAttribute(progressAttribute)}"])${scope}:is(*, ${host})${pseudo[0]}`);
      }
    }
    return { selectors, matches };
  }

  function svgSelectors(selector: string, targets: StylesheetTargets, contexts: ScopeContext[]) {
    return splitSelectors(selector).flatMap(branch => contexts.flatMap(({ root, limits }) => {
      const copies = scopedMatches(root, branch).flatMap(element => {
        const id = targets.svg.get(element);
        return id !== undefined && !limits.some(limit => limit.contains(element)) ? [`[${svgAttribute}="${id}"]`] : [];
      });
      if (!copies.length) return [];
      const scope = root instanceof Element ? scopeSelector([scopeMarker(root)]) : '';
      // The marker restricts the subject. The browser still checks the selector inside each use tree.
      const rewritten = svg?.rewriteRule(targets.root, branch) ?? branch;
      return [`:where(${copies.join(',')})${scope}:is(${rewritten})`];
    }));
  }

  function scopeSelector(markers: string[]) {
    const anchor = `:scope:is(${markers.join(',')})`;
    return `:where(${anchor}, ${anchor} *)`;
  }

  function noteSvgVariables(css: string) {
    syntax.rewriteVariables(css, name => { svgVariables.add(name); return name; });
  }

  function svgDeclarations(style: CSSStyleDeclaration, base: string, source: Element) {
    const declarations = [...style].filter(name => !/^(animation|transition|view-transition)/.test(name)).map(name =>
      `${name}:${style.getPropertyValue(name)}${style.getPropertyPriority(name) ? ' !important' : ''};`).join('');
    noteSvgVariables(declarations);
    return inlineImages(svg?.rewriteUrls(source, declarations) ?? declarations, base);
  }

  function group(prefix: string, rules: Promise<string>[]): Promise<string>[] {
    return [Promise.all(rules).then(css => `${prefix}{${css.join('\n')}}`)];
  }

  function importRules(read: () => Promise<string>[], layer: string | null, supports: string, media: string): Promise<string>[] {
    if (supports && !CSS.supports(supports) && !CSS.supports(`(${supports})`)) return [];
    if (media && !matchMedia(media).matches) return [];
    const rules = read();
    return layer === null ? rules : group(`@layer ${layer}`, rules);
  }

  function isScopeRule(rule: CSSRule): rule is CSSScopeRule {
    return typeof CSSScopeRule !== 'undefined' && rule instanceof CSSScopeRule;
  }

  function scopeMarker(element: Element) {
    const id = scopeIds.get(element) ?? scopeIds.size;
    scopeIds.set(element, id);
    return `[${scopeAttribute}="${id}"]`;
  }

  function scopedMatches(root: ScopeContext['root'], selector: string): Element[] {
    try {
      if (!(root instanceof Element)) return [...root.querySelectorAll(selector)];
      const relative = splitSelectors(selector);
      const explicit = (branch: string) =>
        /:scope(?![-\w])/i.test(branch.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\\./g, ''));
      const query = relative.map(branch => explicit(branch) ? branch : `:scope ${branch}`).join(',');
      const matches = [...root.querySelectorAll(query)];
      if (relative.some(branch => explicit(branch) && root.matches(branch))) matches.push(root);
      return matches;
    } catch (error) {
      // CSS nesting selectors can exist in CSSOM without being accepted by the DOM selector API.
      if (error instanceof DOMException && error.name === 'SyntaxError') return [];
      throw error;
    }
  }

  function resolveNesting(selector: string, anchor: string): string {
    return selector.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\\.|(&)/g,
      (token, nesting: string | undefined) => nesting ? anchor : token);
  }

  function captureScope(rule: CSSScopeRule, parents: ScopeContext[], scoped: boolean, parent?: string) {
    const owner = rule.parentStyleSheet?.ownerNode;
    const implicitRoot = owner instanceof HTMLStyleElement ? owner.parentElement : null;
    const liveStart = rule.start && resolveNesting(rule.start, parent ? `:is(${parent})` : scoped ? ':scope' : '&');
    const liveEnd = rule.end && resolveNesting(rule.end, ':scope');
    const roots = new Set(parents.flatMap(({ root, limits }) => {
      const matches = liveStart ? scopedMatches(root, liveStart) : implicitRoot ? [implicitRoot] : [];
      return matches.filter(candidate => capturedElements.has(candidate) && !limits.some(limit => limit.contains(candidate)));
    }));
    const start = [...roots].map(scopeMarker).join(',');
    const contexts = [...roots].map(root => ({
      root, limits: liveEnd ? scopedMatches(root, liveEnd).filter(element => capturedElements.has(element)) : [],
    }));
    const ends: string[] = [];
    for (const { root, limits } of contexts) {
      const startMarker = `:scope:where(${scopeMarker(root)})`;
      if (limits.includes(root)) ends.push(startMarker);
      const descendants = limits.filter(limit => limit !== root).map(scopeMarker);
      if (descendants.length) ends.push(`${startMarker} :where(${descendants.join(',')})`);
    }
    // Use the original matches. Top-layer nodes no longer have their original siblings in the snapshot.
    const startSelector = start || `[${scopeAttribute}="unmatched"]`;
    return { contexts, prelude: `@scope (:where(${startSelector}))${ends.length ? ` to (${ends.join(',')})` : ''}` };
  }

  function visitRules(rules: CSSRuleList, base: string, targets: StylesheetTargets,
    contexts: ScopeContext[], scoped = false, parent?: string): Promise<string>[] {
    const result: Promise<string>[] = [];
    for (const rule of rules) {
      if (rule instanceof CSSFontFaceRule) {
        // FontFaceSet exposes descriptors for JS-created faces, but not their source bytes.
        // Reuse CSS-backed faces without intercepting the preview's global FontFace constructor.
        result.push(inlineFonts(rule.style.cssText, base).then(css => `@font-face{${css}font-display:block}`));
      } else if (rule instanceof CSSImportRule) {
        result.push(...importRules(() => visitSheet(rule.styleSheet, targets, contexts), rule.layerName, rule.supportsText ?? '', rule.media.mediaText));
      } else if (rule instanceof CSSLayerBlockRule) {
        result.push(...group(`@layer ${rule.name}`, visitRules(rule.cssRules, base, targets, contexts, scoped, parent)));
      } else if (rule instanceof CSSLayerStatementRule) {
        result.push(Promise.resolve(rule.cssText));
      } else if (rule instanceof CSSKeyframesRule && targets.svg.size) {
        const rulesByName = keyframes.get(targets.root) ?? new Map<string, CSSKeyframesRule[]>();
        const named = rulesByName.get(rule.name) ?? [];
        named.push(rule);
        rulesByName.set(rule.name, named);
        keyframes.set(targets.root, rulesByName);
      } else if (rule instanceof CSSPropertyRule) {
        result.push(progressPaint.registration(rule, base));
      } else if (isScopeRule(rule)) {
        const scope = captureScope(rule, contexts, scoped, parent);
        const children = visitRules(rule.cssRules, base, targets, scope.contexts, true);
        if (children.length) result.push(...group(scope.prelude, children));
      } else if (rule instanceof CSSContainerRule) {
        const children = visitRules(rule.cssRules, base, targets, contexts, scoped, parent);
        if (!children.length) continue;
        const block = components(rule.cssText).find(token => token.text.startsWith('{'));
        if (block) result.push(...group(rule.cssText.slice(0, block.start), children));
        if (/\bstyle\(/i.test(rule.conditionText)) {
          for (const name of rule.conditionText.match(/--[\w\u0080-\uFFFF-]+/g) ?? []) styleQueries.add(name);
        }
      } else if (rule instanceof CSSMediaRule && matchMedia(rule.conditionText).matches ||
        rule instanceof CSSSupportsRule && CSS.supports(rule.conditionText)) {
        result.push(...visitRules(rule.cssRules, base, targets, contexts, scoped, parent));
      } else if (rule instanceof CSSStyleRule && (targets.progress.size || targets.svg.size)) {
        const anchor = parent && `:is(${parent})`;
        const selector = anchor ? splitSelectors(rule.selectorText).map(branch => {
          const resolved = resolveNesting(branch, anchor);
          return resolved === branch ? `${anchor} ${branch}` : resolved;
        }).join(', ') : scoped ? resolveNesting(rule.selectorText, ':where(:scope)') : rule.selectorText;
        if (/::-(?:webkit-progress-|moz-progress-bar)/i.test(selector)) {
          const { selectors, matches } = progressSelectors(selector, targets.progress, scoped ? contexts : undefined);
          if (selectors.length) {
            result.push(progressPaint.pseudoDeclarations(rule.style, base, matches).then(css => `${selectors.join(',')}{${css}}`));
          }
        }
        if (targets.svg.size && rule.style.length) {
          const selectors = svgSelectors(selector, targets, contexts);
          const source = targets.svg.keys().next().value;
          if (source && selectors.length) result.push(svgDeclarations(rule.style, base, source).then(css => `${selectors.join(',')}{${css}}`));
        }
        if (rule.cssRules.length) result.push(...visitRules(rule.cssRules, base, targets, contexts, scoped, selector));
      }
    }
    return result;
  }

  function verifiedSource(href: string) {
    if (!URL.canParse(href)) return;
    const url = new URL(href);
    if (url.origin !== location.origin || url.username || url.password || url.search) return;
    try {
      const pathname = decodeURIComponent(url.pathname);
      if (Object.hasOwn(linkedStyles, pathname)) return linkedStyles[pathname];
    } catch { /* A malformed URL cannot name an allowlisted stylesheet. */ }
  }

  function visitVerifiedSheet(base: string, targets: StylesheetTargets, contexts: ScopeContext[], ancestors: ReadonlySet<string>): Promise<string>[] {
    const href = new URL(base);
    href.hash = '';
    const source = verifiedSource(href.href);
    if (!source || ancestors.has(href.href) || ancestors.size >= 32 || opaqueSheets >= 512) return [];
    const limit = Math.min(cssBudget.fileBytes, remainingCss);
    if (source.length > limit) return [];
    const size = encoder.encode(source).byteLength;
    if (size > limit) return [];
    remainingCss -= size;
    opaqueSheets++;
    const next = new Set(ancestors).add(href.href);
    const readable = new CSSStyleSheet();
    const visitText = (css: string) => {
      readable.replaceSync(css);
      return visitRules(readable.cssRules, href.href, targets, contexts);
    };
    // Constructable stylesheets drop @import. Follow only the served CSS members passed by the preview server.
    const result: Promise<string>[] = [];
    const tokens = components(source);
    let offset = 0;
    for (let index = 0; tokens[index]?.text === '@';) {
      const name = tokens[index + 1]?.text.toLowerCase();
      if (name !== 'charset' && name !== 'layer' && name !== 'import') break;
      const start = tokens[index]?.start ?? 0;
      let endIndex = index + 2;
      let end = tokens[endIndex];
      while (end && end.text !== ';' && !end.text.startsWith('{')) end = tokens[++endIndex];
      if (!end || end.text !== ';') break;
      if (name === 'import') {
        result.push(...visitText(source.slice(offset, start)));
        offset = end.end;
        const urlToken = tokens[index + 2]?.text ?? '';
        const link = /^(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^\s"'()]+))(?:\s*\))?$/i.exec(urlToken);
        const path = link?.[1] ?? link?.[2] ?? (/^url\(/i.test(urlToken) ? link?.[3] : undefined);
        const qualifiers = tokens.slice(index + 3, endIndex);
        const layer = qualifiers[0]?.text;
        const layered = /^layer(?:\(.*\))?$/is.test(layer ?? '');
        if (layered) qualifiers.shift();
        const supports = /^supports\((.*)\)$/is.exec(qualifiers[0]?.text ?? '');
        if (supports) qualifiers.shift();
        const media = qualifiers[0] ? source.slice(qualifiers[0].start, end.start) : '';
        if (path && !path.includes('\\') && URL.canParse(path, href)) {
          result.push(...importRules(() => visitVerifiedSheet(new URL(path, href).href, targets, contexts, next),
            layered ? layer?.slice(6, -1) ?? '' : null, supports?.[1] ?? '', media));
        }
      }
      index = endIndex + 1;
    }
    return [...result, ...visitText(source.slice(offset))];
  }

  function visitSheet(sheet: CSSStyleSheet | null, targets: StylesheetTargets, contexts: ScopeContext[]): Promise<string>[] {
    if (!sheet || sheet.disabled || sheet.media.mediaText && !matchMedia(sheet.media.mediaText).matches) return [];
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      return sheet.href ? visitVerifiedSheet(sheet.href, targets, contexts, new Set()) : [];
    }
    return visitRules(rules, sheet.href ?? document.baseURI, targets, contexts);
  }

  const rules = [...scopes].flatMap(([root, targets]) =>
    [...root.styleSheets, ...root.adoptedStyleSheets].flatMap(sheet => visitSheet(sheet, targets, [{ root, limits: [] }])));

  function animatedValue(source: SVGElement, name: string, { value, colorAnimation }: SvgAnimatedProperty) {
    if (!colorAnimation) return value;
    const named = keyframes.get(source.getRootNode())?.get(colorAnimation.name) ?? [];
    // CSSOM resolves currentColor in getKeyframes(). Recover it from the authored
    // endpoint when the available definitions agree, so the use host supplies it.
    const contextual = named.length && named.every(rule => {
      const frames = [...rule.cssRules].filter(frame => frame instanceof CSSKeyframeRule);
      const endpoint = frames.findLast(frame => frame.keyText.split(',').some(offset => Number.parseFloat(offset) / 100 === colorAnimation.progress));
      return endpoint?.style.getPropertyValue(name).toLowerCase() === 'currentcolor';
    });
    return contextual ? 'currentColor' : value;
  }

  for (const [source, { copy, paint }] of svg?.templates ?? []) {
    if (!source.style.length && !paint.size) continue;
    const authored = source.style.length ? svgDeclarations(source.style, source.baseURI, source) : '';
    const animated = [...paint].map(async ([name, property]) => {
      const value = animatedValue(source, name, property);
      const css = await inlineImages(svg?.rewriteUrls(source, value) ?? value, source.baseURI);
      return [name, css] as const;
    });
    rules.push(Promise.all([authored, Promise.all(animated)]).then(([css, properties]) => {
      copy.style.cssText = css;
      for (const [name, css] of properties) copy.style.setProperty(name, css, 'important');
      return '';
    }));
  }
  rules.push(...progressPaint.freeze());
  if (styleQueries.size || scopeIds.size || svgVariables.size) {
    for (const [source, copy] of contextCopies) {
      const scope = scopeIds.get(source);
      if (scope !== undefined) copy.setAttribute(scopeAttribute, String(scope));
      if (styleQueries.size && !(source instanceof SVGElement && svg?.templates.has(source))) {
        const style = getComputedStyle(source);
        for (const name of styleQueries) copy.style.setProperty(name, style.getPropertyValue(name));
      }
      if (svgVariables.size && svg?.inheritance.has(source)) {
        const style = getComputedStyle(source);
        for (const name of svgVariables) {
          const value = style.getPropertyValue(name);
          if (value) rules.push(inlineImages(svg.rewriteUrls(source, value), source.baseURI).then(css => { copy.style.setProperty(name, css); return ''; }));
        }
      }
    }
  }
  return rules;
}
