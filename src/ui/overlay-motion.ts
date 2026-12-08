import { enterEasing, exitEasing, overlayMotion, reducedMotionQuery } from './motion.js';
import { connectClosingSurface, rememberOverlayScroll, snapshotOverlayScroll, type OverlayScroll } from './overlay-exit-surface.js';

const modalSelector = '.helpra-modal-backdrop';
const popupSelector = [
  '.helpra-action-menu__popup', '.helpra-select__listbox', '.helpra-context-menu',
  '.inline-approval-popover', '.agent-delivery-popover', '.frame-export-popover', '.transition-picker-popover',
].join(', ');

interface OverlayExit {
  copy: HTMLElement;
  modal: boolean;
  modalId: string | null;
  remove: () => void;
}

const surfaceCard = (surface: HTMLElement, modal: boolean) => modal ? surface.querySelector('.helpra-modal') : surface;

// The inline approval anchor measures the panel during entry.
const scalesDuringMotion = (card: Element | null) => !card?.matches('.inline-approval-popover');

function currentFrame(card: Element | null, entrance: Animation | undefined, modal: boolean, entered: boolean) {
  const style = card?.isConnected && entrance ? getComputedStyle(card) : undefined;
  if (style?.opacity) return { opacity: style.opacity, scale: style.scale };
  const progress = entrance?.effect?.getComputedTiming().progress ?? (entered ? 1 : 0);
  const initialScale = scalesDuringMotion(card) ? Number((modal ? overlayMotion.modal : overlayMotion.popup).enterScale) : 1;
  return { opacity: String(progress), scale: String(initialScale + (1 - initialScale) * progress) };
}

function popupBounds(surface: HTMLElement) {
  const style = getComputedStyle(surface);
  const rect = surface.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const scale = parseFloat(style.scale) || 1;
  const [x = 0, y = 0] = style.transformOrigin.split(' ').map(parseFloat);
  return { anchored: Boolean(style.positionArea && style.positionArea !== 'none' || style.positionAnchor?.startsWith('--')),
    rect: new DOMRectReadOnly(rect.left - x * (1 - scale), rect.top - y * (1 - scale), rect.width / scale, rect.height / scale) };
}

function animateSurface(surface: HTMLElement, modal: boolean, current?: { opacity: string; scale: string }): Animation[] {
  const profile = modal ? overlayMotion.modal : overlayMotion.popup;
  const options: KeyframeAnimationOptions = current
    ? { duration: profile.exit, easing: exitEasing, fill: 'both' }
    : { duration: profile.enter, easing: enterEasing, fill: 'both' };
  const card = surfaceCard(surface, modal);
  if (!card) return [];
  const opacity = current ? [current.opacity, '0'] : ['0', '1'];
  const scale = current ? [current.scale, profile.exitScale] : [profile.enterScale, '1'];
  const animations = [card.animate(scalesDuringMotion(card) ? { opacity, scale } : { opacity }, options)];
  if (modal) animations.push(surface.animate({ opacity }, { ...options, pseudoElement: '::before' }));
  return animations;
}

function temporarilyUnscale(element: HTMLElement) {
  const value = element.style.getPropertyValue('scale');
  const priority = element.style.getPropertyPriority('scale');
  element.style.setProperty('scale', 'none', 'important');
  return () => element.style.setProperty('scale', value, priority);
}

// Helpra UI releases its top layer, focus trap and scroll lock immediately on close.
// Animate only the inert visual after that cleanup, including when React removes the surface.
export function installOverlayMotion(document: Document) {
  const view = document.defaultView;
  if (!view || typeof view.HTMLElement.prototype.showPopover !== 'function') return;
  const preference = view.matchMedia(reducedMotionQuery);
  const entering = new Map<HTMLElement, Animation[]>();
  const exits = new Set<OverlayExit>();
  const versions = new Map<boolean, number>();
  const scrollPositions: OverlayScroll = new WeakMap();
  const placementEvent = new Event('resize');
  const openingPopups = new Map<HTMLElement, HTMLElement>();
  const openSurfaces = new Map<HTMLElement, { close: () => void; rememberBounds?: () => void }>();
  const placementObserver = new MutationObserver(placePopups);
  const removals = new MutationObserver(records => {
    if (!records.some(record => record.removedNodes.length)) return;
    for (const [surface, { close }] of openSurfaces) {
      if (!surface.isConnected || surface.hasAttribute('popover') && !surface.matches(':popover-open')) close();
    }
  });
  const snapshotPopups = () => {
    for (const { rememberBounds } of openSurfaces.values()) rememberBounds?.();
  };

  function cancelExit(modal: boolean) {
    versions.set(modal, (versions.get(modal) ?? 0) + 1);
    for (const exit of exits) if (exit.modal === modal) exit.remove();
  }

  function observePopupPlacement() {
    for (const popup of openingPopups.keys()) placementObserver.observe(popup, { attributeFilter: ['style'] });
  }

  function placePopups() {
    placementObserver.disconnect();
    // Helpra UI measures synchronously. Keep the animations running while it reads the final geometry.
    const elements = new Set([...openingPopups.keys(), ...openingPopups.values()]);
    const restore = Array.from(elements, temporarilyUnscale);
    try { view?.dispatchEvent(placementEvent); }
    finally {
      restore.forEach(unscale => unscale());
      observePopupPlacement();
    }
  }

  function trackPopupPlacement(popup: HTMLElement, modalId: string) {
    const card = document.querySelector<HTMLElement>(`.helpra-modal[data-modal-id="${CSS.escape(modalId)}"]`);
    const backdrop = card?.closest<HTMLElement>(modalSelector);
    const entrance = backdrop && entering.get(backdrop)?.[0];
    if (!card || !entrance) return;
    openingPopups.set(popup, card);
    // Correct later writes from the primitive's layout observer in the same turn, before paint.
    placePopups();
    function stop() {
      if (!openingPopups.delete(popup)) return;
      entrance?.removeEventListener('finish', stop);
      entrance?.removeEventListener('cancel', stop);
      placementObserver.disconnect();
      observePopupPlacement();
    }
    entrance.addEventListener('finish', stop, { once: true });
    entrance.addEventListener('cancel', stop, { once: true });
    return stop;
  }

  function finishPopupPlacement() {
    for (const [surface, animations] of entering) {
      if (surface.matches(popupSelector)) animations.forEach(animation => animation.finish());
    }
  }

  view.addEventListener('scroll', event => {
    if (event.target instanceof view.Element && event.target.closest(`${modalSelector}, ${popupSelector}`)) {
      rememberOverlayScroll(event.target, scrollPositions);
    }
    finishPopupPlacement();
    snapshotPopups();
  }, true);
  view.addEventListener('resize', event => {
    if (event !== placementEvent) {
      finishPopupPlacement();
      snapshotPopups();
    }
  }, true);
  for (const type of ['pointerdown', 'keydown', 'click', 'focusout']) document.addEventListener(type, snapshotPopups, true);
  preference.addEventListener('change', () => {
    if (!preference.matches) return;
    for (const animations of entering.values()) animations.forEach(animation => animation.finish());
    for (const exit of exits) exit.remove();
  });

  document.addEventListener('beforetoggle', event => {
    if (event.newState !== 'open' || !(event.target instanceof view.HTMLElement)) return;
    const surface = event.target;
    const modal = surface.matches(modalSelector);
    if ((!modal && !surface.matches(popupSelector)) || surface.hasAttribute('data-overlay-exit')) return;
    // Reopening may happen before the removal observer sees the previous native close.
    openSurfaces.get(surface)?.close();
    cancelExit(modal);
    if (modal) cancelExit(false);

    const modalId = modal ? surfaceCard(surface, true)?.getAttribute('data-modal-id') ?? null
      : surface.getAttribute('data-modal-portal');
    const nativeHost = surface.closest<HTMLDialogElement>('dialog[open]');
    const themeOwner = surface.closest('[data-theme]');
    let entered = preference.matches;
    let closed = false;
    let layout: ResizeObserver | undefined;
    let stopPlacement: (() => void) | undefined;
    let bounds: ReturnType<typeof popupBounds>;
    function rememberBounds() {
      if (!surface.isConnected || !surface.matches(':popover-open')) return;
      const measured = popupBounds(surface);
      if (!measured) return;
      // When the trigger drops its anchor name, the browser can move the popup to the viewport origin.
      if (bounds?.anchored && measured.anchored && Math.hypot(measured.rect.left, measured.rect.top) < 0.1) return;
      bounds = measured;
    }
    const popupStyle = new MutationObserver(rememberBounds);
    if (!modal) popupStyle.observe(surface, { attributeFilter: ['style'] });
    // Register after the primitive's observer so it positions the full-size popup first.
    queueMicrotask(() => {
      if (closed || !surface.matches(':popover-open')) return;
      let initialized = false;
      layout = new ResizeObserver(() => {
        if (!modal) rememberBounds();
        if (initialized) return;
        initialized = true;
        if (modal) layout?.disconnect();
        snapshotOverlayScroll(surface, scrollPositions);
        if (preference.matches) { entered = true; return; }
        entered = false;
        if (!modal && modalId) stopPlacement = trackPopupPlacement(surface, modalId);
        if (!modal) rememberBounds();
        const animations = animateSurface(surface, modal);
        const entrance = animations[0];
        if (!entrance) return;
        entering.set(surface, animations);
        entrance.addEventListener('finish', () => {
          entered = true;
          if (entering.get(surface) === animations) entering.delete(surface);
          animations.forEach(animation => animation.cancel());
        }, { once: true });
      });
      layout.observe(surface);
    });

    const version = versions.get(modal);
    if (!openSurfaces.size) removals.observe(document, { childList: true, subtree: true });
    openSurfaces.set(surface, modal ? { close } : { close, rememberBounds });
    function beforeClose(event: ToggleEvent) {
      if (event.newState === 'closed') close();
    }
    surface.addEventListener('beforetoggle', beforeClose);

    function close() {
      if (closed) return;
      closed = true;
      if (!modal) rememberBounds();
      if (surface.isConnected) snapshotOverlayScroll(surface, scrollPositions);
      surface.removeEventListener('beforetoggle', beforeClose);
      openSurfaces.delete(surface);
      if (!openSurfaces.size) removals.disconnect();
      layout?.disconnect();
      popupStyle.disconnect();
      stopPlacement?.();
      const animations = entering.get(surface) ?? [];
      entering.delete(surface);
      // Sample an interrupted entrance before cancelling it so an early close starts from the visible frame.
      const current = currentFrame(surfaceCard(surface, modal), animations[0], modal, entered);
      animations.forEach(animation => animation.cancel());
      queueMicrotask(() => {
        if (preference.matches || versions.get(modal) !== version || surface.matches(':popover-open')) return;
        if (Number(current.opacity) <= 0 || !modal && !bounds) return;
        const host = nativeHost?.isConnected && nativeHost.open ? nativeHost : document.body;
        const theme = (surface.closest('[data-theme]') ?? themeOwner)?.getAttribute('data-theme') ?? null;
        const copy = connectClosingSurface(surface, scrollPositions, host, theme, bounds?.rect);
        if (modal && modalId) {
          // Native popovers stack in show order. Keep earlier child exits above their scrim.
          for (const exit of exits) {
            if (exit.modal || exit.modalId !== modalId) continue;
            exit.copy.hidePopover();
            exit.copy.showPopover();
          }
        }
        const closing = animateSurface(copy, modal, current);
        const timer = setTimeout(remove, (modal ? overlayMotion.modal.exit : overlayMotion.popup.exit) + 50);
        function remove() {
          clearTimeout(timer);
          closing.forEach(animation => animation.cancel());
          copy.remove();
          exits.delete(exit);
        }
        const exit = { copy, modal, modalId, remove };
        exits.add(exit);
        closing[0]?.addEventListener('finish', remove, { once: true });
      });
    }
  }, true);
}
