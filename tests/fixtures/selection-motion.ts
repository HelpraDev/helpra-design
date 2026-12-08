import { expect, type Locator } from '@playwright/test';

export const selectedSegment = ':scope > :is([aria-selected="true"], [aria-checked="true"], [aria-pressed="true"])';

export async function expectSelectionAligned(rail: Locator) {
  await expect.poll(() => rail.evaluate((track, selector) => {
    const selected = track.querySelector(selector)?.getBoundingClientRect();
    const pill = track.querySelector('.sliding-pill')?.getBoundingClientRect();
    if (!selected || !pill || !pill.width) return Infinity;
    return Math.max(...(['top', 'left', 'width', 'height'] as const).map(key => Math.abs(pill[key] - selected[key])));
  }, selectedSegment)).toBeLessThan(0.1);
}

export async function expectSelectionMotion(
  rail: Locator,
  action: () => Promise<void>,
  panelSelector?: string,
  { animateHeight = true }: { animateHeight?: boolean } = {},
) {
  await expectSelectionAligned(rail);
  const { from, heightBefore } = await rail.evaluate((track, { selector, panelSelector }) => {
    const bounds = track.querySelector(selector)?.getBoundingClientRect();
    if (!bounds) throw new Error('Missing initial selection');
    const origin = track.getBoundingClientRect();
    return { from: { left: (bounds.left - origin.left) * track.clientWidth / origin.width,
      top: (bounds.top - origin.top) * track.clientHeight / origin.height }, heightBefore: panelSelector
      ? document.querySelector(panelSelector)?.clientHeight : undefined };
  }, { selector: selectedSegment, panelSelector });
  const [proof] = await Promise.all([
    rail.evaluate(async (track, { selector, panelSelector, from, heightBefore, animateHeight }) => {
      const pill = track.querySelector('.sliding-pill');
      if (!pill) throw new Error('Missing selection indicator');
      const deadline = performance.now() + 1500;
      while (performance.now() < deadline) {
        const animation = pill.getAnimations()[0];
        const selected = track.querySelector(selector);
        const position = (item: Element) => {
          const bounds = item.getBoundingClientRect();
          const origin = track.getBoundingClientRect();
          return { left: (bounds.left - origin.left) * track.clientWidth / origin.width,
            top: (bounds.top - origin.top) * track.clientHeight / origin.height };
        };
        const to = selected && position(selected);
        if (animation && to && Math.hypot(to.left - from.left, to.top - from.top) > 0.1) {
          const panel = panelSelector ? document.querySelector(panelSelector) : null;
          const content = panel?.querySelector('.motion-tab-content:not(.motion-tab-outgoing)');
          const fade = content?.getAnimations()[0];
          const exitFade = animateHeight ? undefined : panel?.querySelector('.motion-tab-outgoing')?.getAnimations()[0];
          const resize = panel?.getAnimations()[0];
          const animations = [animation, ...(fade ? [fade] : []), ...(exitFade ? [exitFade] : []), ...(resize ? [resize] : [])];
          for (const item of animations) item.pause();
          await Promise.all(animations.map(item => item.ready));
          const axis = Math.abs(to.left - from.left) > Math.abs(to.top - from.top) ? 'left' : 'top';
          const sample = (progress: number) => {
            for (const item of animations) {
              const duration = item.effect?.getTiming().duration;
              if (typeof duration === 'number') item.currentTime = duration * progress;
            }
            const style = content ? getComputedStyle(content) : null;
            return { position: position(pill)[axis], height: panel?.clientHeight,
              opacity: style ? Number(style.opacity) : undefined, translate: style?.translate, transform: style?.transform };
          };
          const frames = [sample(0), sample(0.25), sample(1)];
          for (const item of animations) item.finish();
          return { from: from[axis], to: to[axis], heightBefore, frames, duration: animation.effect?.getTiming().duration,
            easing: animation.effect?.getTiming().easing, fadeDuration: fade?.effect?.getTiming().duration,
            exitFadeDuration: exitFade?.effect?.getTiming().duration };
        }
        await new Promise(requestAnimationFrame);
      }
      throw new Error('Missing sliding selection animation');
    }, { selector: selectedSegment, panelSelector, from, heightBefore, animateHeight }),
    action(),
  ]);
  const [start, middle, end] = proof.frames;
  if (!start || !middle || !end) throw new Error('Missing motion frames');
  expect(proof.duration).toBe(170);
  expect(proof.easing).toBe('cubic-bezier(0.2, 0.9, 0.2, 1)');
  expect(Math.abs(start.position - proof.from)).toBeLessThan(0.1);
  expect(middle.position).toBeGreaterThan(Math.min(proof.from, proof.to));
  expect(middle.position).toBeLessThan(Math.max(proof.from, proof.to));
  expect(Math.abs(end.position - proof.to)).toBeLessThan(0.1);
  if (panelSelector) {
    expect(proof.fadeDuration).toBe(115);
    expect([start.opacity, middle.opacity, end.opacity]).toEqual([0, 0.25, 1]);
    expect(proof.frames.every(frame => frame.translate === 'none' && frame.transform === 'none')).toBe(true);
    if (!animateHeight) {
      expect(proof.exitFadeDuration).toBe(115);
      const settledHeight = await rail.evaluate((track, selector) => track.ownerDocument.querySelector(selector)?.clientHeight, panelSelector);
      expect(settledHeight).toBeGreaterThan(0);
      expect(proof.frames.map(frame => frame.height)).toEqual([settledHeight, settledHeight, settledHeight]);
    } else if (proof.heightBefore !== end.height) {
      expect(start.height).toBe(proof.heightBefore);
      expect(middle.height).not.toBe(start.height);
      expect(middle.height).not.toBe(end.height);
    }
  }
  await expectSelectionAligned(rail);
}
