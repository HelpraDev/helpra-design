import { expect, type Locator, type Page } from '@playwright/test';

export function gate() {
  let release = () => {};
  const pending = new Promise<void>(resolve => { release = resolve; });
  return { pending, release };
}

export function captureErrors(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', message => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', error => pageErrors.push(error.message));
  return { consoleErrors, pageErrors };
}

export async function pauseExit(page: Page) {
  await page.locator('.startup-splash').evaluate(element => {
    element.addEventListener('transitionrun', event => {
      if (!(event instanceof TransitionEvent) || event.propertyName !== 'opacity') return;
      for (const animation of element.getAnimations()) {
        animation.pause();
        const duration = animation.effect?.getComputedTiming().duration;
        if (typeof duration === 'number') animation.currentTime = duration / 2;
      }
    });
  });
}

export async function expectExit(splash: Locator) {
  await expect.poll(() => splash.evaluate(node => node.getAnimations().some(animation => animation.playState === 'paused'))).toBe(true);
  await expect(splash).toHaveCSS('pointer-events', 'none');
  const fade = await splash.evaluate(node => ({
    opacity: Number(getComputedStyle(node).opacity),
    duration: node.getAnimations().find(animation => animation instanceof CSSTransition && animation.transitionProperty === 'opacity')
      ?.effect?.getComputedTiming().duration,
  }));
  expect(fade.duration).toBe(300);
  expect(fade.opacity).toBeGreaterThan(0);
  expect(fade.opacity).toBeLessThan(1);
}
