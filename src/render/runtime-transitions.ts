import type { PreviewTransitionRule } from '../contracts/render.js';

export interface ResolvedPreviewTransition {
  element: Element;
  targetArtboardId: string;
  targetName: string;
  transitionId?: string;
  label?: string;
  triggerKind: 'explicit' | 'declarative';
}

/**
 * Serialized into the preview iframe SDK. Handles explicit and declarative
 * screen transition matching, hover tooltip, cursor styling, selector generation,
 * and Play-mode clickable hotspot highlights.
 */
export function createRuntimeTransitions(
  getMode: () => string,
  isPanning: () => boolean,
  validId: (value: unknown) => value is string,
  onTooltipShown: (shownAt: number) => void,
  tooltipTokens: string,
 createId: () => string,
) {
  let rules: PreviewTransitionRule[] = [];
  let targets: Record<string, string> = {};
  let hover: { element: Element; shownAt: number } | null = null;
  let tooltipEl: HTMLDivElement | null = null;
  let hotspotHost: HTMLDivElement | null = null;
  let hotspotFadeTimer: number | undefined;
  let hotspotHideTimer: number | undefined;
  const cursorStyle = document.createElement('style');
  cursorStyle.dataset.helpraInternal = '';

  const cssEscape = (value: string): string =>
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(value)
      : value.replace(/([^\w-])/g, '\\$1');

  const safeMatches = (el: Element, selector: string): boolean => {
    try {
      return el.matches(selector);
    } catch {
      return false;
    }
  };

  const safeQueryAll = (selector: string): Element[] => {
    try {
      return Array.from(document.querySelectorAll(selector));
    } catch {
      return [];
    }
  };

  const hasKnownTarget = (id: string): boolean => {
    const keys = Object.keys(targets);
    return keys.length === 0 || Object.hasOwn(targets, id);
  };

  const declarativeOf = (el: Element): string | undefined => {
    const attr = el.getAttribute('data-design-link') ?? el.getAttribute('data-navigate-to');
    if (attr) {
      const trimmed = attr.trim();
      if (validId(trimmed)) return trimmed;
    }
    const tag = el.tagName.toLowerCase();
    if (tag === 'a' || tag === 'area') {
      const href = el.getAttribute('href')?.trim() ?? '';
      if (href.startsWith('#artboard:')) {
        const id = href.slice('#artboard:'.length).trim();
        if (validId(id)) return id;
      }
    }
    return undefined;
  };

  const matchesRule = (el: Element, rule: PreviewTransitionRule): boolean => {
    if (rule.nodeId) {
      if (el.getAttribute('data-design-id') !== rule.nodeId) return false;
      if (rule.instanceId !== undefined) {
        const inst = el.closest('[data-design-instance]')?.getAttribute('data-design-instance');
        if (inst !== rule.instanceId) return false;
      }
      if (rule.selector && !safeMatches(el, rule.selector)) return false;
      return true;
    }
    return rule.selector ? safeMatches(el, rule.selector) : false;
  };

  const matchElement = (el: Element): ResolvedPreviewTransition | null => {
    if (el.closest('[data-helpra-internal]')) return null;
    for (const rule of rules) {
      if (matchesRule(el, rule)) {
        return {
          element: el,
          targetArtboardId: rule.targetArtboardId,
          targetName: rule.targetName || targets[rule.targetArtboardId] || rule.targetArtboardId,
          transitionId: rule.id,
          ...(rule.label ? { label: rule.label } : {}),
          triggerKind: 'explicit',
        };
      }
    }
    const declared = declarativeOf(el);
    if (declared && hasKnownTarget(declared)) {
      return {
        element: el,
        targetArtboardId: declared,
        targetName: targets[declared] || declared,
        triggerKind: 'declarative',
      };
    }
    return null;
  };

  const resolve = (start: Element | null): ResolvedPreviewTransition | null => {
    let cur = start;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (cur.closest('[data-helpra-internal]')) return null;
      const hit = matchElement(cur);
      if (hit) return hit;
      cur = cur.parentElement;
    }
    return null;
  };

  const computeSelector = (el: Element): string | undefined => {
    if (!document.body || el === document.body || el === document.documentElement || el.closest('[data-helpra-internal]')) {
      return undefined;
    }
    if (el.id) {
      const idSel = `#${cssEscape(el.id)}`;
      if (safeQueryAll(idSel).length === 1) return idSel;
    }
    const parts: string[] = [];
    let cur: Element | null = el;
    while (cur && cur !== document.body && cur !== document.documentElement && parts.length < 8) {
      if (cur !== el && cur.id) {
        const idSel = `#${cssEscape(cur.id)}`;
        if (safeQueryAll(idSel).length === 1) {
          parts.unshift(idSel);
          break;
        }
      }
      if (cur !== el) {
        const designId = cur.getAttribute('data-design-id');
        if (designId) {
          const dSel = `[data-design-id="${cssEscape(designId)}"]`;
          if (safeQueryAll(dSel).length === 1) {
            parts.unshift(dSel);
            break;
          }
        }
      }
      const tag = cur.tagName.toLowerCase();
      const parent: Element | null = cur.parentElement;
      if (!parent) {
        parts.unshift(tag);
        break;
      }
      const currentEl = cur;
      const siblings = Array.from(parent.children).filter((child) => child.tagName === currentEl.tagName);
      if (siblings.length <= 1) {
        parts.unshift(tag);
      } else {
        const index = siblings.indexOf(cur) + 1;
        parts.unshift(`${tag}:nth-of-type(${index})`);
      }
      cur = parent;
    }
    const candidate = parts.join(' > ');
    if (!candidate || candidate.length > 500) return undefined;
    try {
      return document.querySelector(candidate) === el ? candidate : undefined;
    } catch {
      return undefined;
    }
  };

  const updateCursorRules = (): void => {
    if (getMode() === 'comment') {
      cursorStyle.remove();
      return;
    }
    const selectors: string[] = [
      '[data-design-link]',
      '[data-navigate-to]',
      'a[href^="#artboard:"]',
      'area[href^="#artboard:"]',
    ];
    for (const rule of rules) {
      if (rule.nodeId) {
        const idPart = `[data-design-id="${cssEscape(rule.nodeId)}"]`;
        if (rule.instanceId) {
          const instPart = `[data-design-instance="${cssEscape(rule.instanceId)}"]`;
          selectors.push(`${instPart}${idPart}`, `${instPart} ${idPart}`);
        } else {
          selectors.push(idPart);
        }
      } else if (rule.selector) {
        try {
          document.querySelector(rule.selector);
          selectors.push(rule.selector);
        } catch { /* Skip invalid CSS selector. */ }
      }
    }
    cursorStyle.textContent = `${selectors.join(', ')} { cursor: pointer !important; }`;
    if (!cursorStyle.isConnected && document.head) document.head.append(cursorStyle);
  };

  const ensureTooltip = (): HTMLDivElement => {
    if (tooltipEl && tooltipEl.isConnected) return tooltipEl;
    const el = document.createElement('div');
    el.dataset.helpraInternal = '';
    el.dataset.helpraTransitionTooltip = 'true';
    el.popover = 'manual';
    el.id = `helpra-transition-tip-${createId()}`;
    // Keep the browser's display:none for a closed popover after the style reset.
    el.style.cssText = 'all:initial!important;display:revert!important;position:fixed!important;inset:auto!important;margin:0!important;padding:4px 8px!important;border:0!important;border-radius:7px!important;background:var(--float-bg)!important;color:var(--ink)!important;font:500 11px/1.25 Inter,ui-sans-serif,system-ui,-apple-system,sans-serif!important;white-space:nowrap!important;max-width:260px!important;overflow:hidden!important;text-overflow:ellipsis!important;box-shadow:var(--shadow-lift)!important;pointer-events:none!important;';
    const style = document.createElement('style');
    style.dataset.helpraInternal = '';
    style.textContent = `${tooltipTokens}#${el.id}::backdrop{all:initial!important;background:transparent!important;opacity:0!important;pointer-events:none!important;}`;
    document.head?.append(style);
    document.documentElement.append(el);
    tooltipEl = el;
    return el;
  };

  const hideTooltip = (): void => {
    hover = null;
    if (tooltipEl?.matches(':popover-open')) {
      try { tooltipEl.hidePopover(); } catch { /* Already closed. */ }
    }
  };

  const showTooltip = (hit: ResolvedPreviewTransition, shownAt: number): void => {
    if (!hit.element.isConnected) { hideTooltip(); return; }
    const tip = ensureTooltip();
    tip.dataset.theme = hit.element.closest('[data-theme="light"], [data-theme="dark"]')?.getAttribute('data-theme')
      ?? (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
    const text = hit.label && hit.label !== hit.targetName
      ? `${hit.label} · → ${hit.targetName}`
      : `→ ${hit.targetName}`;
    tip.textContent = text;
    if (!tip.matches(':popover-open')) {
      try { tip.showPopover(); } catch { return; }
    }
    const anchor = hit.element.getBoundingClientRect();
    const box = tip.getBoundingClientRect();
    const gap = 6;
    const margin = 6;
    const top = anchor.top - box.height - gap >= margin
      ? anchor.top - box.height - gap
      : Math.min(window.innerHeight - box.height - margin, anchor.bottom + gap);
    const idealLeft = anchor.left + (anchor.width - box.width) / 2;
    const left = Math.max(margin, Math.min(idealLeft, window.innerWidth - box.width - margin));
    tip.style.setProperty('left', `${Math.round(left)}px`, 'important');
    tip.style.setProperty('top', `${Math.round(top)}px`, 'important');
    hover = { element: hit.element, shownAt };
    onTooltipShown(shownAt);
  };

  const hideHotspots = (): void => {
    window.clearTimeout(hotspotFadeTimer);
    window.clearTimeout(hotspotHideTimer);
    if (hotspotHost) {
      hotspotHost.textContent = '';
      if (hotspotHost.matches(':popover-open')) {
        try { hotspotHost.hidePopover(); } catch { /* Already closed. */ }
      }
    }
  };

  const collectHotspotElements = (): { element: Element; targetArtboardId: string }[] => {
    const seen = new Set<Element>();
    const result: { element: Element; targetArtboardId: string }[] = [];
    const add = (el: Element, targetArtboardId: string) => {
      if (seen.has(el) || el.closest('[data-helpra-internal]')) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      seen.add(el);
      result.push({ element: el, targetArtboardId });
    };
    for (const rule of rules) {
      if (rule.nodeId) {
        const candidates = safeQueryAll(`[data-design-id="${cssEscape(rule.nodeId)}"]`);
        for (const el of candidates) {
          if (matchesRule(el, rule)) add(el, rule.targetArtboardId);
        }
      } else if (rule.selector) {
        for (const el of safeQueryAll(rule.selector)) add(el, rule.targetArtboardId);
      }
    }
    for (const el of safeQueryAll('[data-design-link], [data-navigate-to], a[href^="#artboard:"], area[href^="#artboard:"]')) {
      const target = declarativeOf(el);
      if (target && hasKnownTarget(target)) add(el, target);
    }
    return result;
  };

  const flashHotspots = (): boolean => {
    const items = collectHotspotElements();
    if (!items.length) return false;
    window.clearTimeout(hotspotFadeTimer);
    window.clearTimeout(hotspotHideTimer);
    if (!hotspotHost || !hotspotHost.isConnected) {
      const host = document.createElement('div');
      host.dataset.helpraInternal = '';
      host.dataset.helpraTransitionHotspots = 'true';
      host.popover = 'manual';
      host.id = `helpra-hotspots-${createId()}`;
      const style = document.createElement('style');
      style.dataset.helpraInternal = '';
      style.textContent = `#${host.id}::backdrop{all:initial!important;background:transparent!important;opacity:0!important;pointer-events:none!important;}` +
        `@media(prefers-reduced-motion:no-preference){#${host.id}{--helpra-flash-motion:opacity 200ms cubic-bezier(0.2,0,0,1)!important;}}`;
      document.head?.append(style);
      document.documentElement.append(host);
      hotspotHost = host;
    }
    hotspotHost.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;margin:0!important;padding:0!important;border:0!important;background:transparent!important;pointer-events:none!important;opacity:1!important;transition:var(--helpra-flash-motion,none)!important;';
    hotspotHost.textContent = '';
    for (const { element, targetArtboardId } of items) {
      const rect = element.getBoundingClientRect();
      const box = document.createElement('div');
      box.dataset.helpraInternal = '';
      box.dataset.helpraTransitionHotspot = 'true';
      box.dataset.targetArtboardId = targetArtboardId;
      box.style.cssText = `all:initial!important;position:fixed!important;left:${rect.x}px!important;top:${rect.y}px!important;width:${rect.width}px!important;height:${rect.height}px!important;box-sizing:border-box!important;border:1.5px solid #d98261!important;background:rgba(217,130,97,0.22)!important;border-radius:6px!important;pointer-events:none!important;`;
      hotspotHost.append(box);
    }
    if (!hotspotHost.matches(':popover-open')) {
      try { hotspotHost.showPopover(); } catch { return false; }
    }
    hotspotFadeTimer = window.setTimeout(() => {
      if (hotspotHost) hotspotHost.style.setProperty('opacity', '0', 'important');
    }, 460);
    hotspotHideTimer = window.setTimeout(hideHotspots, 460 + (matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 200));
    return true;
  };

  document.addEventListener('pointermove', (event) => {
    if (getMode() === 'comment' || isPanning() || event.altKey || event.buttons || event.pointerType === 'touch') {
      hideTooltip();
      return;
    }
    const target = event.target instanceof Element ? event.target : null;
    const hit = resolve(target);
    if (!hit) {
      hideTooltip();
      return;
    }
    if (hover?.element !== hit.element) showTooltip(hit, performance.timeOrigin + event.timeStamp);
  }, true);

  document.addEventListener('pointerout', (event) => {
    if (hover && (!(event.relatedTarget instanceof Node) || !hover.element.contains(event.relatedTarget))) {
      hideTooltip();
    }
  }, true);
  document.documentElement.addEventListener('pointerleave', hideTooltip);
  document.addEventListener('mouseout', (event) => {
    if (!event.relatedTarget) hideTooltip();
  }, true);
  // Run before the runtime translates wheel and pan gestures into canvas input.
  for (const type of ['pointerdown', 'pointercancel', 'click', 'wheel', 'scroll']) {
    addEventListener(type, hideTooltip, { passive: true, capture: true });
  }
  for (const type of ['blur', 'pagehide', 'resize']) addEventListener(type, hideTooltip);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Alt' || event.key === 'Escape') hideTooltip();
  }, true);

  return {
    set(nextRules: PreviewTransitionRule[], nextTargets: Record<string, string>): void {
      rules = nextRules;
      targets = nextTargets;
      hideTooltip();
      updateCursorRules();
    },
    syncMode(): void {
      hideTooltip();
      if (getMode() === 'comment') hideHotspots();
      updateCursorRules();
    },
    resolve,
    declarativeOf,
    computeSelector,
    dismissTooltip(shownAt: number): void {
      if (hover?.shownAt === shownAt) hideTooltip();
    },
    hideHotspots,
    flashHotspots,
  };
}
