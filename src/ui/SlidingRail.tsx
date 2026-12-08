import { useLayoutEffect, useRef, type ComponentPropsWithoutRef } from "react";
import { reducedMotionQuery, selectionMotion } from './motion.js';

type Box = { x: number; y: number; width: number; height: number };

const activeItem = ':scope > :is([aria-current]:not([aria-current="false"]), [aria-selected="true"], [aria-checked="true"], [aria-pressed="true"])';

function measureInRail(item: HTMLElement, rail: HTMLElement): Box {
  const bounds = item.getBoundingClientRect();
  const track = rail.getBoundingClientRect();
  // Rects include the ancestor modal's entrance scale. Map them back to the rail's CSS pixels.
  const { width, height } = getComputedStyle(rail);
  const scaleX = track.width / parseFloat(width) || 1;
  const scaleY = track.height / parseFloat(height) || 1;
  return {
    x: (bounds.left - track.left) / scaleX - rail.clientLeft + rail.scrollLeft,
    y: (bounds.top - track.top) / scaleY - rail.clientTop + rail.scrollTop,
    width: bounds.width / scaleX,
    height: bounds.height / scaleY,
  };
}

function followSelection(list: HTMLElement) {
  const indicator = document.createElement('span');
  indicator.className = 'sliding-pill';
  indicator.hidden = true;
  indicator.setAttribute('aria-hidden', 'true');
  list.prepend(indicator);
  const preference = matchMedia(reducedMotionQuery);
  const cancel = () => { for (const animation of indicator.getAnimations()) animation.cancel(); };
  let previous: { item: HTMLElement; box: Box } | undefined;

  function measure() {
    const item = list.querySelector<HTMLElement>(activeItem);
    if (!item?.offsetHeight) {
      cancel();
      indicator.hidden = true;
      previous = undefined;
      return;
    }
    const box = measureInRail(item, list);
    const old = previous;
    const moved = old && old.item !== item;
    // Resizes and label changes update the same selection in place.
    if (!moved && old && (['x', 'y', 'width', 'height'] as const).every(key =>
      Math.abs(old.box[key] - box[key]) < 0.01)) return;

    const matrix = moved && !preference.matches
      ? new DOMMatrixReadOnly(getComputedStyle(indicator).transform) : undefined;
    cancel();
    const target = `translate3d(${box.x}px, ${box.y}px, 0)`;
    indicator.style.width = `${box.width}px`;
    indicator.style.height = `${box.height}px`;
    indicator.style.transform = target;
    indicator.hidden = false;
    if (old && matrix) {
      const origin = `translate3d(${matrix.e}px, ${matrix.f}px, 0) scale(${old.box.width * matrix.a / box.width}, ${old.box.height * matrix.d / box.height})`;
      indicator.animate([{ transform: origin }, { transform: target }], selectionMotion);
    }
    previous = { item, box };
  }

  const observer = new ResizeObserver(measure);
  function observeItems() {
    observer.disconnect();
    observer.observe(list);
    for (const item of list.children) if (item !== indicator) observer.observe(item);
  }
  const updates = new MutationObserver(records => {
    if (records.some(record => record.type === 'childList' && record.target === list)) observeItems();
    measure();
  });
  observeItems();
  updates.observe(list, { childList: true, attributes: true, subtree: true,
    attributeFilter: ['aria-current', 'aria-selected', 'aria-checked', 'aria-pressed'] });
  const onPreferenceChange = () => { if (preference.matches) cancel(); };
  preference.addEventListener('change', onPreferenceChange);
  measure();
  return () => {
    observer.disconnect();
    updates.disconnect();
    preference.removeEventListener('change', onPreferenceChange);
    cancel();
    indicator.remove();
  };
}

/** Decorate an existing control's rail, leaving selection and keyboard handling to its owner. */
export function SlidingRail({ children, className = "", track, ...props }: ComponentPropsWithoutRef<"div"> & { track?: string }) {
  const rail = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const host = rail.current;
    const list = track ? host?.querySelector<HTMLElement>(track) : host;
    if (!list) return;
    if (track) list.classList.add('sliding-rail');
    const cleanup = followSelection(list);
    return () => {
      cleanup();
      if (track) list.classList.remove('sliding-rail');
    };
  }, [track]);

  return <div {...props} ref={rail} className={track ? 'sliding-rail-host' : `sliding-rail ${className}`}>{children}</div>;
}
