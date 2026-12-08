import { expect, type Locator, type Page } from '@playwright/test';

export async function pauseNextPopupEntrance(page: Page, selector: string) {
  await page.evaluate(selector => {
    function onOpen(event: ToggleEvent) {
      const popup = event.target;
      if (event.newState !== 'open' || !(popup instanceof HTMLElement) || !popup.matches(selector)) return;
      document.removeEventListener('beforetoggle', onOpen, true);
      const animate = popup.animate;
      popup.animate = function (keyframes, options) {
        popup.animate = animate;
        const entrance = animate.call(popup, keyframes, options);
        entrance.pause();
        return entrance;
      };
    }
    document.addEventListener('beforetoggle', onOpen, true);
  }, selector);
}

export async function expectPopupExit(menu: Locator, selector: string, options: {
  at?: number;
  anchored?: boolean;
  detach?: boolean;
  moveAnchor?: { trigger: string; focusTarget: string };
} = {}) {
  const proof = await menu.evaluate(async (surface, { selector, at, anchored, detach, moveAnchor }) => {
    const frame = () => new Promise(requestAnimationFrame);
    const deadline = performance.now() + 1800;
    let entrance = surface.getAnimations()[0];
    while (at !== undefined && !entrance && performance.now() < deadline) {
      await frame();
      entrance = surface.getAnimations()[0];
    }
    if (at !== undefined) {
      if (!entrance) throw new Error('Missing popup entrance');
      entrance.pause();
      await entrance.ready;
      entrance.currentTime = at;
    } else entrance?.finish();

    const sample = (element: Element) => {
      const style = getComputedStyle(element);
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height, opacity: Number(style.opacity), scale: parseFloat(style.scale) || 1,
        translate: style.translate, anchor: style.positionAnchor, left: style.left, top: style.top };
    };
    const originalY = sample(surface).y;
    const trigger = moveAnchor && document.querySelector<HTMLElement>(moveAnchor.trigger);
    const focusTarget = moveAnchor && document.querySelector<HTMLElement>(moveAnchor.focusTarget);
    if (moveAnchor && (!trigger || !focusTarget)) throw new Error('Missing popup trigger or outside focus target');
    if (trigger) { trigger.style.position = 'relative'; trigger.style.top = '-45px'; }
    const before = sample(surface);
    const paint = (element: Element | null) => {
      if (!element) return null;
      const { backgroundColor, color } = getComputedStyle(element);
      return { backgroundColor, color };
    };
    const selectedBackground = paint(surface.querySelector('[aria-checked="true"]'))?.backgroundColor;
    const selectedPaint = paint(surface.querySelector('[aria-selected="true"]'));
    if (anchored && !before.anchor.startsWith('--')) throw new Error('Expected a CSS-anchor-positioned menu');
    const connected = new Promise<HTMLElement>((resolve, reject) => {
      const observer = new MutationObserver(() => {
        const copy = document.querySelector<HTMLElement>(`${selector}[data-overlay-exit]`);
        if (!copy) return;
        observer.disconnect();
        clearTimeout(timer);
        resolve(copy);
      });
      const timer = setTimeout(() => { observer.disconnect(); reject(new Error('Missing popup exit clone')); }, 1500);
      observer.observe(document.body, { childList: true, subtree: true });
    });
    if (detach) surface.remove();
    else if (focusTarget) focusTarget.focus({ preventScroll: true });
    else (document.activeElement ?? surface).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    const copy = await connected;
    const exit = copy.getAnimations()[0];
    if (!exit) throw new Error('Missing popup exit animation');
    exit.pause();
    await exit.ready;
    exit.currentTime = 0;
    const first = sample(copy);
    const exitBackground = paint(copy.querySelector('[data-exit-checked]'))?.backgroundColor;
    const exitSelectedPaint = paint(copy.querySelector('[data-exit-selected="true"]'));
    exit.currentTime = 40;
    const middle = sample(copy);
    exit.currentTime = 80;
    const last = sample(copy);
    const result = { before, first, middle, last, selectedBackground, exitBackground, inert: copy.inert,
      selectedPaint, exitSelectedPaint, movement: before.y - originalY,
      hidden: copy.getAttribute('aria-hidden'), leakedSelection: !!copy.querySelector('[aria-checked], [aria-selected]'),
      entranceTiming: entrance?.effect?.getTiming(), exitTiming: exit.effect?.getTiming(),
      fixed: getComputedStyle(copy).position === 'fixed' };
    exit.finish();
    return result;
  }, { selector, ...options });
  if (options.at !== undefined) {
    expect(proof.entranceTiming?.duration).toBe(110);
    expect(proof.entranceTiming?.easing).toBe('cubic-bezier(0.22, 1, 0.36, 1)');
    expect(proof.before.opacity).toBeGreaterThan(0);
    expect(proof.before.opacity).toBeLessThan(1);
  }
  expect(proof.exitTiming?.duration).toBe(80);
  expect(proof.exitTiming?.easing).toBe('cubic-bezier(0.4, 0, 1, 1)');
  expect(proof.first.opacity).toBeCloseTo(proof.before.opacity, 2);
  expect(proof.first.scale).toBeCloseTo(proof.before.scale, 3);
  expect(proof.middle.opacity).toBeGreaterThan(0);
  expect(proof.middle.opacity).toBeLessThan(proof.first.opacity);
  expect(proof.last.opacity).toBe(0);
  expect(proof.last.scale).toBeCloseTo(0.98);
  expect(proof.first.translate).toBe('none');
  for (const key of ['x', 'y', 'width', 'height'] as const) {
    expect(Math.abs(proof.first[key] - proof.before[key])).toBeLessThan(0.2);
  }
  expect(proof.first.anchor).toBe('none');
  expect([proof.middle.left, proof.middle.top]).toEqual([proof.first.left, proof.first.top]);
  expect([proof.last.left, proof.last.top]).toEqual([proof.first.left, proof.first.top]);
  expect(proof.inert && proof.fixed).toBe(true);
  expect(proof.hidden).toBe('true');
  expect(proof.leakedSelection).toBe(false);
  if (options.moveAnchor) expect(proof.movement).toBeCloseTo(-45, 1);
  await expect(menu.page().locator(`${selector}[data-overlay-exit]`)).toHaveCount(0);
  return proof;
}

export async function expectReducedPopup(trigger: Locator, selector: string) {
  const page = trigger.page();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const live = page.locator(`${selector}:popover-open:not([data-overlay-exit])`);
  await trigger.click();
  await expect(live).toBeVisible();
  expect(await live.evaluate(panel => ({ animations: panel.getAnimations().length,
    scale: getComputedStyle(panel).scale, opacity: getComputedStyle(panel).opacity })))
    .toEqual({ animations: 0, scale: 'none', opacity: '1' });
  await page.keyboard.press('Escape');
  await expect(page.locator(selector)).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
}
