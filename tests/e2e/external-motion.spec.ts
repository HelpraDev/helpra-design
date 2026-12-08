import { expect, test, type Locator } from '@playwright/test';
import { expectSelectionMotion } from '../fixtures/selection-motion.js';
import { signIn } from '../fixtures/external-account-browser.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';

async function expectAligned(rail: Locator) {
  await expect.poll(() => rail.evaluate(node => {
    const selection = node.querySelector('[aria-current], [aria-selected="true"]')?.getBoundingClientRect();
    const pill = node.querySelector('.sliding-pill')?.getBoundingClientRect();
    if (!pill || !selection) return Infinity;
    return Math.max(...(['top', 'left', 'width', 'height'] as const).map(key => Math.abs(pill[key] - selection[key])));
  })).toBeLessThan(0.1);
}

async function movePill(rail: Locator, target: Locator) {
  const before = await rail.boundingBox();
  const motion = await target.evaluate(async item => {
    const rail = item.parentElement!;
    const selected = rail.querySelector<HTMLElement>('[aria-current], [aria-selected="true"]')!;
    const isCatalog = rail.getAttribute('role') === 'tablist';
    const indicator = '.sliding-pill';
    const railStart = rail.getBoundingClientRect();
    const start = (rail.querySelector(indicator) ?? selected).getBoundingClientRect();
    const end = item.getBoundingClientRect();
    const horizontal = Math.abs(end.left - start.left) > Math.abs(end.top - start.top);
    const coordinate = (rect: DOMRect) => horizontal ? rect.left : rect.top;
    const positions = [coordinate(start)];
    const durations = new Set<number>();
    const intervals: number[] = [];
    let last = 0;
    let crossfaded = false;
    let railMovement = 0;
    let layoutShift = 0;
    function record(entries: PerformanceEntry[]) {
      for (const entry of entries as (PerformanceEntry & { hadRecentInput: boolean; value: number })[]) {
        if (!entry.hadRecentInput) layoutShift += entry.value;
      }
    }
    const observer = new PerformanceObserver(list => record(list.getEntries()));
    observer.observe({ type: 'layout-shift' });
    const settings = Boolean(item.closest('.account-nav'));
    const panels = isCatalog ? document.querySelector('.home-catalog-panels') : null;
    const catalogTransition = new MutationObserver(() => {
      const outgoing = panels?.querySelector('.home-catalog-panel[inert]');
      const incoming = panels?.querySelector('.home-catalog-panel:not([inert])');
      if (!outgoing || !incoming) return;
      const fades = [outgoing, incoming].flatMap(panel => panel.getAnimations().filter(
        animation => animation instanceof CSSTransition && animation.transitionProperty === 'opacity',
      ));
      if (fades.length !== 2 || fades.some(fade => fade.effect?.getTiming().duration !== 115)) return;
      catalogTransition.disconnect();
      // Sample both effects together, even when Chromium skips paint frames under load.
      for (const fade of fades) { fade.pause(); fade.currentTime = 57.5; }
      crossfaded = [outgoing, incoming].every(panel => Number(getComputedStyle(panel).opacity) === 0.5);
      for (const fade of fades) fade.play();
    });
    if (panels) catalogTransition.observe(panels, { childList: true, subtree: true, attributeFilter: ['data-active'] });
    (item as HTMLElement).click();
    await new Promise<void>(resolve => {
      const begin = performance.now();
      function frame(now: number) {
        const box = rail.getBoundingClientRect();
        for (const key of ['x', 'y', 'width', 'height'] as const) {
          railMovement = Math.max(railMovement, Math.abs(box[key] - railStart[key]));
        }
        const pill = rail.querySelector(indicator);
        const animations = pill?.getAnimations() ?? [];
        if (last && animations.length) intervals.push(now - last);
        last = now;
        positions.push(coordinate((pill ?? item).getBoundingClientRect()));
        if (settings && !crossfaded && document.documentElement.hasAttribute('data-account-transition')) {
          const names = document.getAnimations().filter(a => a instanceof CSSAnimation).map(a => a.animationName);
          crossfaded = names.includes('external-content-out') && names.includes('external-backdrop-in');
        }
        for (const animation of animations) {
          const duration = animation.effect?.getTiming().duration;
          if (typeof duration === 'number') durations.add(duration);
        }
        if (now - begin < 550) requestAnimationFrame(frame);
        else resolve();
      }
      requestAnimationFrame(frame);
    });
    record(observer.takeRecords());
    observer.disconnect();
    catalogTransition.disconnect();
    const min = Math.min(coordinate(start), coordinate(end));
    const max = Math.max(coordinate(start), coordinate(end));
    return { crossfaded, railMovement, layoutShift, moved: positions.some(value => value > min + 1 && value < max - 1),
      arrived: Math.abs(positions.at(-1)! - coordinate(end)), isCatalog, durations: [...durations],
      frames: intervals.length, medianFrameMs: intervals.sort((a, b) => a - b)[Math.floor(intervals.length / 2)],
      maxFrameMs: intervals.at(-1) };
  });
  expect(motion.railMovement).toBe(0);
  expect(motion.layoutShift).toBe(0);
  expect(motion.moved).toBe(true);
  expect(motion.crossfaded).toBe(true);
  expect(motion.arrived).toBeLessThan(0.1);
  expect(motion.durations).toEqual([170]);
  expect(await rail.boundingBox()).toEqual(before);
  if (motion.isCatalog) await expect(target).toHaveAttribute('aria-selected', 'true');
  else await expectAligned(rail);
  return motion;
}

const setups = [['dark', 'en'], ['dark', 'ru'], ['light', 'en'], ['light', 'ru']] as const;

for (const [theme, language] of setups) test(`slides catalog, settings and Git provider selections in ${theme} and ${language}`, async ({}, info) => {
  const app = await externalEditorFixture({ tls: true });
  try {
    const browser = await app.launchBrowser();
    try {
      const page = await browser.newPage({ locale: language, colorScheme: theme, viewport: { width: 1280, height: 800 } });
      const ru = language === 'ru';
      await page.addInitScript(({ theme, language }) => {
        localStorage.setItem('helpra-design-ui-theme', theme);
        localStorage.setItem('helpra.ui.language', language);
      }, { theme, language });
      const errors: string[] = [];
      page.on('pageerror', reason => errors.push(reason.message));
      page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
      await page.route('**/api/**', async route => {
        await new Promise(resolve => setTimeout(resolve, 100));
        await route.continue();
      });
      await signIn(page, app.controlOrigin, admin.email, admin.password, language);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(page.locator('html')).toHaveAttribute('lang', language);
      const tabs = page.getByRole('tablist');
      const systemTab = tabs.getByRole('tab', { name: ru ? /Дизайн-системы/ : /Design systems/ });
      const projectTab = tabs.getByRole('tab', { name: ru ? /Проекты/ : /Projects/ });
      await expect(projectTab).toHaveAttribute('aria-selected', 'true');
      await expect(page.locator('.home-catalog-panel:not([inert])')).toHaveCSS('opacity', '1');
      const homeMotion = await movePill(tabs, systemTab);
      await page.screenshot({ path: info.outputPath('home-systems.png') });
      await projectTab.click();
      await expect(page.getByRole('tabpanel')).toHaveCount(1);
      await expect(page.locator('.home-catalog-panel[inert]')).toHaveCount(0);
      const card = page.locator('.project-accordion-item').first();
      const button = card.locator('.project-row-trigger');
      const reveal = card.locator('.project-reveal');
      const height = await button.evaluate(async trigger => {
        const panel = trigger.closest('.project-accordion-item')!.querySelector('.project-reveal')!;
        const body = panel.querySelector<HTMLElement>('.project-reveal-content')!;
        const samples = [panel.clientHeight];
        let clippedText = false;
        let faded = false;
        (trigger as HTMLElement).click();
        const begin = performance.now();
        await new Promise<void>(resolve => {
          function frame(now: number) {
            samples.push(panel.clientHeight);
            const opacity = Number(getComputedStyle(body).opacity);
            if (opacity > 0 && panel.clientHeight < body.scrollHeight) clippedText = true;
            if (opacity > 0 && opacity < 1) faded = true;
            if (now - begin < 500) requestAnimationFrame(frame);
            else resolve();
          }
          requestAnimationFrame(frame);
        });
        return { first: samples[0], last: samples.at(-1)!, steps: new Set(samples).size, clippedText, faded };
      });
      expect(height.first).toBe(0);
      expect(height.last).toBeGreaterThan(10);
      expect(height.steps).toBeGreaterThan(2);
      expect(height.clippedText).toBe(true);
      expect(height.faded).toBe(true);
      await button.click();
      await expect(reveal).toHaveAttribute('inert');
      await button.click();
      await expect(button).toHaveAttribute('aria-expanded', 'true');
      await expect(reveal).toHaveCSS('opacity', '1');
      await button.click();
      await expect(reveal.locator('.project-expanded-body')).toHaveCount(0);
      await page.screenshot({ path: info.outputPath('home-projects.png') });
      await page.getByTestId('home-account-trigger').click();
      await page.getByRole('link', { name: ru ? 'Настройки' : 'Settings' }).click();
      const nav = page.locator('.account-nav-items');
      await expectAligned(nav);
      const settingsMotion = await movePill(nav, nav.getByRole('link', { name: ru ? 'Роли и права' : 'Roles' }));
      await page.screenshot({ path: info.outputPath(`settings-${theme}.png`) });
      await nav.getByRole('link', { name: ru ? 'Сотрудники' : 'People' }).click();
      await nav.getByRole('link', { name: ru ? 'Токены доступа' : 'Access tokens' }).click();
      await nav.getByRole('link', { name: ru ? 'Профиль' : 'Profile' }).click();
      await expect(page.getByRole('heading', { name: ru ? 'Профиль' : 'Profile' })).toBeVisible();
      await expectAligned(nav);
      await nav.getByRole('link', { name: ru ? 'Git и почта' : 'Git and mail' }).click();
      await page.getByRole('button', { name: ru ? 'Добавить профиль' : 'Add profile' }).click();
      const providers = page.getByRole('dialog').getByRole('radiogroup');
      const gitlab = providers.getByRole('radio', { name: 'GitLab' });
      const github = providers.getByRole('radio', { name: 'GitHub' });
      await expectSelectionMotion(providers, () => gitlab.press('ArrowLeft'));
      await expect(github).toBeFocused();
      const focusedShadow = await github.evaluate(item => {
        const reference = document.createElement('span');
        reference.style.boxShadow = '0 0 0 1px var(--focus-ring)';
        item.append(reference);
        const expected = getComputedStyle(reference).boxShadow;
        reference.remove();
        return { actual: getComputedStyle(item).boxShadow, expected };
      });
      expect(focusedShadow.actual).toBe(focusedShadow.expected);
      await expect(providers.locator('.sliding-pill')).not.toHaveCSS('box-shadow', 'none');
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await github.press('ArrowRight');
      await expect(gitlab).toBeChecked();
      expect(await providers.locator('.sliding-pill').evaluate(item => item.getAnimations().length)).toBe(0);
      await page.keyboard.press('Escape');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await nav.getByRole('link', { name: ru ? 'Профиль' : 'Profile' }).click();
      await page.setViewportSize({ width: 390, height: 800 });
      await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
      await expectAligned(nav);
      await nav.getByRole('link', { name: ru ? 'Токены доступа' : 'Access tokens' }).click();
      await expectAligned(nav);
      expect(await nav.locator('.sliding-pill').evaluate(item => item.getAnimations().length)).toBe(0);
      if (theme === 'dark') {
        await page.getByRole('button', { name: ru ? 'Настройки аккаунта' : 'Account settings' }).click();
        await page.getByRole('button', { name: ru ? /светлую тему/i : /light theme/i }).click();
      }
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
      await expect(page.locator('.account-skeleton')).toHaveCount(0);
      await page.screenshot({ path: info.outputPath('settings-light-mobile.png') });
      await info.attach('frame-samples', { body: JSON.stringify({ homeMotion, settingsMotion }), contentType: 'application/json' });
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  } finally { await app.close(); }
});
