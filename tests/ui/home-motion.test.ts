import { chromium, expect as ui, type Browser, type Locator, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'vite';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { createDemoProject } from '../../src/project/index.js';
import { createService } from '../../src/service/index.js';
import { expectSelectionAligned, expectSelectionMotion } from '../fixtures/selection-motion.js';
import { expectCompactPopup } from '../fixtures/compact-popup-shadows.js';

let root: string;
let service: Awaited<ReturnType<typeof createService>>;
let browser: Browser;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'helpra-home-motion-'));
  const uiDir = join(root, 'ui');
  await build({ configFile: 'vite.ui.config.ts', logLevel: 'silent', build: { outDir: uiDir } });
  service = await createService({ stateDir: join(root, 'state'), uiDir, controlPort: 0, previewPort: 0 });
  for (const folder of ['studio', 'agency']) {
    const project = join(root, folder);
    await createDemoProject(project);
    await service.workspace.openProject({ rootPath: project });
  }
  browser = await chromium.launch();
});

afterAll(async () => {
  try { await browser?.close(); }
  finally {
    try {
      await service?.close();
      if (service) await expect(fetch(`${service.controlOrigin}/api/health`)).rejects.toThrow();
    } finally { if (root) await rm(root, { recursive: true, force: true }); }
  }
});

async function disclosureFrames(trigger: Locator) {
  return trigger.evaluate(async button => {
    const card = button.closest('.project-accordion-item');
    const panel = card?.querySelector<HTMLElement>('.project-reveal');
    const content = panel?.firstElementChild;
    const chevron = button.querySelector('.project-chevron');
    const neighbor = card?.nextElementSibling;
    if (!(button instanceof HTMLElement) || !panel || !content || !chevron || !neighbor) throw new Error('Missing disclosure');
    const snapshot = () => ({
      height: panel.offsetHeight, neighborTop: neighbor.getBoundingClientRect().top,
      opacity: Number(getComputedStyle(content).opacity), rotate: getComputedStyle(chevron).rotate,
      translate: getComputedStyle(content).translate,
    });
    const frames = [snapshot()];
    button.click();
    await new Promise<void>(resolve => {
      const frame = () => {
        frames.push(snapshot());
        if (panel.getAnimations({ subtree: true }).length || chevron.getAnimations().length || frames.length === 2) requestAnimationFrame(frame);
        else resolve();
      };
      requestAnimationFrame(frame);
    });
    return { first: frames[0], last: frames.at(-1), frames,
      timing: [getComputedStyle(panel).transitionDuration, getComputedStyle(panel).transitionTimingFunction,
        getComputedStyle(content).transitionTimingFunction, getComputedStyle(chevron).transitionDuration,
        getComputedStyle(chevron).transitionTimingFunction],
      chevronMuted: getComputedStyle(chevron).color === getComputedStyle(panel).getPropertyValue('--text-muted')
        || getComputedStyle(chevron).color === getComputedStyle(card?.querySelector('.project-section-title') ?? chevron).color,
    };
  });
}

const liveMenu = '.helpra-action-menu__popup:not([data-overlay-exit])';
const closingMenu = '.helpra-action-menu__popup[data-overlay-exit]';
const closingModal = '.helpra-modal-backdrop[data-overlay-exit]';

async function overlayFrames(page: Page, selector: string, modal: boolean, exiting: boolean) {
  return page.evaluate(async options => {
    const deadline = performance.now() + 5000;
    let element: Element | null;
    let scrim: HTMLElement | null;
    let animations: Animation[];
    do {
      element = document.querySelector(options.selector);
      scrim = options.modal ? element?.parentElement ?? null : null;
      animations = (scrim ?? element)?.getAnimations({ subtree: true }).filter(animation =>
        animation.effect instanceof KeyframeEffect &&
        (animation.effect.target === element || animation.effect.pseudoElement === '::before' && animation.effect.target === scrim)) ?? [];
      if (animations.length) break;
      await new Promise(requestAnimationFrame);
    } while (performance.now() < deadline);
    const [animation] = animations;
    const duration = animation?.effect?.getTiming().duration;
    if (!element || !animation || typeof duration !== 'number') throw new Error(`Missing overlay animation for ${options.selector}`);
    const target = element;
    await Promise.all(animations.map(item => item.ready));
    const easing = animation.effect?.getTiming().easing;
    const sample = (time: number) => {
      for (const item of animations) { item.pause(); item.currentTime = time; }
      const style = getComputedStyle(target);
      return { opacity: Number(style.opacity), scale: Number(style.scale), translate: style.translate,
        backdrop: scrim ? Number(getComputedStyle(scrim, '::before').opacity) : undefined };
    };
    const container = scrim ?? element;
    const uninteractable = container.hasAttribute('inert') && getComputedStyle(container).pointerEvents === 'none';
    const start = sample(0);
    const middle = sample(duration / 2);
    const end = sample(duration);
    for (const item of animations) item.finish();
    return { duration, easing, start, middle, end, uninteractable };
  }, { selector, modal, exiting });
}

async function expectOverlayMotion(page: Page, selector: string, modal: boolean, action: () => Promise<void>, exiting = false) {
  const [{ duration, easing, start, middle, end, uninteractable }] = await Promise.all([
    overlayFrames(page, selector, modal, exiting), action(),
  ]);
  expect(duration).toBe(exiting ? (modal ? 105 : 80) : (modal ? 145 : 110));
  expect(easing).toBe(exiting ? 'cubic-bezier(0.4, 0, 1, 1)' : 'cubic-bezier(0.22, 1, 0.36, 1)');
  const visible = { opacity: 1, scale: 1, translate: 'none', backdrop: modal ? 1 : undefined };
  const hidden = { opacity: 0, scale: exiting ? (modal ? 0.985 : 0.98) : (modal ? 0.982 : 0.975), translate: 'none', backdrop: modal ? 0 : undefined };
  expect(start).toEqual(exiting ? visible : hidden);
  expect(end).toEqual(exiting ? hidden : visible);
  expect(middle.opacity).toBeGreaterThan(0);
  expect(middle.opacity).toBeLessThan(1);
  expect(middle.scale).toBeGreaterThan(hidden.scale);
  expect(middle.scale).toBeLessThan(1);
  expect(middle.translate).toBe('none');
  expect(uninteractable).toBe(exiting);
  if (modal) expect(middle.backdrop).toBeCloseTo(middle.opacity);
}

const themes = ['dark', 'light'] as const;
const languages = ['ru', 'en'] as const;
const setups = themes.flatMap(theme => languages.map(language => ({ theme, language })));

async function openHome(theme: typeof themes[number], language: typeof languages[number]) {
  const page = await browser.newPage({ colorScheme: theme, locale: language });
  await page.addInitScript(({ theme, language }) => {
    localStorage.setItem('helpra-design-ui-theme', theme);
    localStorage.setItem('helpra.ui.language', language);
  }, { theme, language });
  await page.goto(service.controlOrigin);
  await ui(page.locator('.startup-content:not([inert])')).toBeAttached();
  return page;
}

test.each([
  'permanent removal',
  'reopen after cleanup',
  'reopen in the same task',
] as const)('an open popup releases its layout observer on %s', async scenario => {
  const page = await openHome('dark', 'en');
  try {
    const proof = await page.evaluate(async scenario => {
      const NativeObserver = window.ResizeObserver;
      const observing = new Set<ResizeObserver>();
      let peak = 0;
      const ancestor = document.createElement('div');
      const parent = document.createElement('div');
      const popup = document.createElement('div');
      popup.className = 'helpra-context-menu';
      popup.popover = 'manual';
      popup.textContent = 'Nested popup';
      window.ResizeObserver = class extends NativeObserver {
        override observe(element: Element, options?: ResizeObserverOptions) {
          if (element === popup) {
            observing.add(this);
            peak = Math.max(peak, observing.size);
          }
          super.observe(element, options);
        }
        override disconnect() {
          observing.delete(this);
          super.disconnect();
        }
      };
      async function finishEntrance() {
        const deadline = performance.now() + 2000;
        while (performance.now() < deadline) {
          const entrance = popup.getAnimations().find(animation => animation.playState !== 'finished');
          if (entrance) { entrance.finish(); return; }
          await new Promise(requestAnimationFrame);
        }
        throw new Error('Missing popup animation');
      }
      try {
        parent.append(popup);
        ancestor.append(parent);
        document.body.append(ancestor);
        popup.showPopover();
        await finishEntrance();
        const observers = [observing.size];
        let nativeClosed: boolean | undefined;
        if (scenario !== 'permanent removal') {
          ancestor.remove();
          document.body.append(ancestor);
          nativeClosed = popup.isConnected && !popup.matches(':popover-open');
          if (scenario === 'reopen after cleanup') {
            await Promise.resolve();
            observers.push(observing.size);
            popup.showPopover();
          } else {
            popup.showPopover();
            observers.push(observing.size);
          }
          await finishEntrance();
          observers.push(observing.size);
        }
        ancestor.remove();
        await Promise.resolve();
        observers.push(observing.size);
        await Promise.resolve();
        const exit = document.querySelector<HTMLElement>('.helpra-context-menu[data-overlay-exit]');
        return { observers, peak, nativeClosed, exit: Boolean(exit?.inert), connected: popup.isConnected };
      } finally {
        window.ResizeObserver = NativeObserver;
        ancestor.remove();
      }
    }, scenario);
    const permanentlyRemoved = scenario === 'permanent removal';
    expect(proof.observers).toEqual(permanentlyRemoved ? [1, 0] : [1, 0, 1, 0]);
    expect(proof.peak).toBe(1);
    expect(proof.nativeClosed).toBe(permanentlyRemoved ? undefined : true);
    expect(proof.exit).toBe(true);
    expect(proof.connected).toBe(false);
    await ui(page.locator('.helpra-context-menu[data-overlay-exit]')).toHaveCount(0);
  } finally { await page.close(); }
});

const projectInformation = (page: Page) => page.locator('.project-row-tool[aria-haspopup="dialog"]').first();
const infoCard = '.project-info-modal[data-modal-id]';
const closingInfoCard = `${closingModal} > .project-info-modal`;

test.each(setups)('a detached exit redacts credentials before insertion in $theme and $language', async ({ theme, language }) => {
  const page = await openHome(theme, language);
  try {
    await expectOverlayMotion(page, infoCard, true, () => projectInformation(page).press('Enter'));
    const observed = await page.locator(infoCard).evaluate(async card => {
      const examples = ['example-password', 'example-default', 'example-otp', 'example-mcp-key'];
      const form = document.createElement('form');
      form.id = 'credential-fixture';
      card.append(form);
      form.innerHTML = '<label for="credential" id="credential-label">Credential</label>' +
        '<input id="credential" type="password" name="password" form="credential-fixture" ' +
        'aria-labelledby="credential-label" aria-describedby="credential-help" aria-controls="credential-help" ' +
        'aria-owns="credential-help" list="credential-help" tabindex="0">' +
        '<input autocomplete="one-time-code" name="code">' +
        '<input type="radio" name="selection" checked>' +
        '<pre data-private><code></code></pre>';
      const inputs = form.querySelectorAll('input');
      const [password, otp] = inputs;
      const snippet = form.querySelector('code');
      if (!password || !otp || !snippet) throw new Error('Missing privacy fixture');
      password.defaultValue = examples[1] ?? '';
      password.value = examples[0] ?? '';
      otp.value = examples[2] ?? '';
      snippet.textContent = examples[3] ?? '';
      snippet.parentElement?.setAttribute('title', examples[3] ?? '');
      const close = card.querySelector<HTMLElement>('.helpra-modal__close');
      if (!close) throw new Error('Missing modal close button');
      const clone = await new Promise<HTMLElement>((resolve, reject) => {
        const observer = new MutationObserver(() => {
          const element = document.querySelector<HTMLElement>('.helpra-modal-backdrop[data-overlay-exit]');
          if (element?.isConnected) { observer.disconnect(); clearTimeout(timer); resolve(element); }
        });
        const timer = setTimeout(() => { observer.disconnect(); reject(new Error('Missing connected exit clone')); }, 1000);
        observer.observe(document.body, { subtree: true, childList: true });
        close.click();
      });
      const copies = [...clone.querySelectorAll('input')];
      const fields = copies.flatMap(field => [field.value, field.defaultValue]);
      const formData = [...clone.querySelectorAll('form')].flatMap(copy => [...new FormData(copy).values()]);
      return {
        containsCredential: examples.some(example => [clone.outerHTML, ...fields, ...formData].join(' ').includes(example)),
        hasAssociation: !!clone.querySelector('[name], [id], [form], [for], [list], [tabindex]') ||
          [...clone.querySelectorAll('*')].some(node => node.getAttributeNames().some(name => name.startsWith('aria-'))),
        hidden: clone.getAttribute('aria-hidden'),
        entries: formData.length,
        maskedPassword: copies[0]?.value.match(/^•+$/)?.[0] !== undefined,
        inert: clone.inert,
      };
    });
    expect(observed).toEqual({ containsCredential: false, hasAssociation: false, entries: 0, maskedPassword: true, inert: true, hidden: 'true' });
  } finally { await page.close(); }
});

test.each(themes)('a modal opened with reduced motion can animate on close in %s', async theme => {
  const page = await openHome(theme, 'en');
  try {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await projectInformation(page).press('Enter');
    await ui(page.locator(infoCard)).toHaveCSS('scale', 'none');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expectOverlayMotion(page, closingInfoCard, true, () => page.keyboard.press('Escape'), true);
  } finally { await page.close(); }
});

test.each(themes)('an open modal still animates after reduced motion is toggled on and off in %s', async theme => {
  const page = await openHome(theme, 'en');
  try {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expectOverlayMotion(page, infoCard, true, () => projectInformation(page).press('Enter'));
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(async () => {
      // Let the browser deliver its media change before switching back.
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expectOverlayMotion(page, closingInfoCard, true, () => page.keyboard.press('Escape'), true);
  } finally { await page.close(); }
});

test.each(themes)('MCP JSON keeps its scroll position while closing in %s', async theme => {
  const language = theme === 'dark' ? 'ru' : 'en';
  const page = await openHome(theme, language);
  try {
    await page.setViewportSize({ width: 390, height: 205 });
    const card = page.getByRole('dialog', { name: language === 'ru' ? 'Настройки MCP' : 'MCP settings' });
    await expectOverlayMotion(page, '[data-modal-id]:has(.mcp-dialog-body)', true,
      () => page.getByTestId('home-mcp-settings-btn').press('Enter'));
    await card.getByRole('tab', { name: 'JSON', exact: true }).press('Enter');
    await ui(card.getByText(/(?:MCP configuration · JSON|Конфигурация MCP · JSON)/)).toBeVisible();
    const position = await card.evaluate(async dialog => {
      const scroll = dialog.querySelector<HTMLElement>('.helpra-modal__body');
      const code = dialog.querySelector<HTMLElement>('pre');
      if (!scroll || !code) throw new Error('Missing MCP scrollers');
      code.style.maxWidth = '105px';
      code.style.whiteSpace = 'pre';
      code.style.overflowX = 'auto';
      scroll.scrollTop = scroll.scrollHeight;
      code.scrollLeft = code.scrollWidth;
      // Deliver the real scroll events before React unmounts the focused dialog.
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      const before = { top: scroll.scrollTop, left: code.scrollLeft };
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      const deadline = performance.now() + 1000;
      do {
        await new Promise(requestAnimationFrame);
        const clone = document.querySelector('.helpra-modal-backdrop[data-overlay-exit]:has(.mcp-dialog-body)');
        if (clone) return { before, after: {
          top: clone.querySelector('.helpra-modal__body')?.scrollTop,
          left: clone.querySelector('pre')?.scrollLeft,
        } };
      } while (performance.now() < deadline);
      throw new Error('Missing MCP exit');
    });
    expect(position.before.top).toBeGreaterThan(0);
    expect(position.before.left).toBeGreaterThan(0);
    expect(position.after).toEqual(position.before);
  } finally { await page.close(); }
});

const liveSelect = '.helpra-select__listbox:not([data-overlay-exit])';

test.each(setups)('an early Project Info Select keeps modal motion and viewport placement in $theme and $language', async ({ theme, language }) => {
  const page = await openHome(theme, language);
  try {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setViewportSize({ width: 390, height: 420 });
    await projectInformation(page).press('Enter');
    const card = page.locator(infoCard);
    const result = await card.evaluate(async dialog => {
      const select = dialog.querySelector<HTMLElement>('[role="combobox"]');
      if (!select) throw new Error('Missing project design-system Select');
      let animation = dialog.getAnimations()[0];
      const deadline = performance.now() + 1000;
      while (!animation && performance.now() < deadline) {
        await new Promise(requestAnimationFrame);
        animation = dialog.getAnimations()[0];
      }
      if (!animation) throw new Error('Missing modal entrance');
      animation.pause();
      await animation.ready;
      animation.currentTime = 0;
      const before = Number(getComputedStyle(dialog).opacity);
      select.focus();
      select.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      await Promise.resolve();
      const popup = document.querySelector('.helpra-select__listbox:popover-open');
      if (!popup) throw new Error('Missing early Select popup');
      const after = Number(getComputedStyle(dialog).opacity);
      if (animation.playState === 'paused') animation.play();
      const visibleFrames = [];
      const end = performance.now() + 1000;
      let popupStarted = false;
      let settledFrames = 0;
      do {
        await new Promise(requestAnimationFrame);
        const modalStyle = getComputedStyle(dialog);
        const settled = modalStyle.scale === 'none';
        settledFrames = settled ? settledFrames + 1 : 0;
        popupStarted ||= popup.getAnimations().length > 0;
        const style = getComputedStyle(popup);
        const opacity = Number(style.opacity);
        if (popupStarted && opacity > 0) {
          const rect = popup.getBoundingClientRect();
          // The listbox scales around its left edge. Remove its own intentional scale from the measured width.
          const popupScale = Number.parseFloat(style.scale) || 1;
          const geometry = [Number.parseFloat(style.left), Number.parseFloat(style.top), Number.parseFloat(style.width),
            rect.left, rect.top, rect.width / popupScale];
          visibleFrames.push({ geometry, cssPosition: [style.left, style.width], opacity, settled, modalOpacity: Number(modalStyle.opacity) });
        }
      } while (settledFrames < 3 && performance.now() < end);
      return { before, after, playbackRate: animation.playbackRate, visibleFrames };
    });
    expect(result.before).toBe(0);
    expect(result.after).toBe(0);
    expect(result.playbackRate).toBe(1);
    expect(result.visibleFrames[0]?.opacity).toBeLessThan(1);
    expect(result.visibleFrames.some(frame => frame.modalOpacity > 0 && frame.modalOpacity < 1)).toBe(true);
    expect(result.visibleFrames.at(-1)?.settled).toBe(true);
    const jumps = result.visibleFrames.slice(1).map((frame, index) => {
      const previous = result.visibleFrames[index]!;
      return Math.max(...frame.geometry.map((value, axis) => Math.abs(value - previous.geometry[axis]!)));
    });
    expect(Math.max(...jumps)).toBeLessThanOrEqual(0.5);
    expect(new Set(result.visibleFrames.map(frame => frame.cssPosition.join(' '))).size).toBe(1);
    const popup = page.locator(liveSelect);
    await ui(popup).toHaveCSS('position', 'fixed');
    await ui(popup).toHaveAttribute('data-modal-portal', (await card.getAttribute('data-modal-id')) ?? 'missing');
    await ui(popup).toHaveAttribute('data-theme', theme);
    await ui(card).toHaveCSS('scale', 'none');
    await ui(popup).toHaveCSS('scale', 'none');
    await ui.poll(() => popup.evaluate(element => {
      const anchor = document.querySelector('.project-info-modal [role="combobox"]');
      if (!anchor) throw new Error('Missing Select anchor');
      const trigger = anchor.getBoundingClientRect();
      const box = element.getBoundingClientRect();
      const left = Math.max(8, Math.min(trigger.left, innerWidth - box.width - 8));
      const verticalGap = Math.min(Math.abs(box.top - trigger.bottom - 4), Math.abs(trigger.top - box.bottom - 4));
      return Math.max(Math.abs(box.left - left), Math.abs(trigger.width - box.width), verticalGap,
        8 - box.left, 8 - box.top, box.right - (innerWidth - 8), box.bottom - (innerHeight - 8));
    })).toBeLessThan(1);
    await ui(card.getByRole('combobox')).toBeFocused();
    expect(errors).toEqual([]);
  } finally { await page.close(); }
});

test.each(themes)('closing an early Select leaves no queued placement frames in %s', async theme => {
  const page = await openHome(theme, 'en');
  try {
    await page.setViewportSize({ width: 390, height: 420 });
    await projectInformation(page).press('Enter');
    const proof = await page.locator(infoCard).evaluate(async dialog => {
      const select = dialog.querySelector<HTMLElement>('[role="combobox"]');
      if (!select) throw new Error('Missing project design-system Select');
      const nativeRequest = window.requestAnimationFrame;
      const nextFrame = () => new Promise(resolve => nativeRequest.call(window, resolve));
      let animation = dialog.getAnimations()[0];
      const deadline = performance.now() + 1000;
      while (!animation && performance.now() < deadline) {
        await nextFrame();
        animation = dialog.getAnimations()[0];
      }
      if (!animation) throw new Error('Missing modal entrance');
      animation.pause();
      await animation.ready;
      animation.currentTime = 0;
      const press = (key: string) => select.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      let closed = false;
      let requestsAfterClose = 0;
      let callbacksAfterClose = 0;
      window.requestAnimationFrame = callback => {
        if (closed) requestsAfterClose += 1;
        return nativeRequest.call(window, time => {
          if (closed) callbacksAfterClose += 1;
          callback(time);
        });
      };
      try {
        select.focus();
        press('ArrowDown');
        await nextFrame();
        await nextFrame();
        const popup = document.querySelector('.helpra-select__listbox:popover-open');
        if (!popup) throw new Error('Missing early Select popup');
        press('Escape');
        await Promise.resolve();
        closed = !popup.matches(':popover-open');
        const modalStillEntering = getComputedStyle(dialog).opacity === '0';
        animation.play();
        await animation.finished.catch(() => undefined);
        await nextFrame();
        return { closed, modalStillEntering, requestsAfterClose, callbacksAfterClose };
      } finally { window.requestAnimationFrame = nativeRequest; }
    });
    expect(proof).toEqual({ closed: true, modalStillEntering: true, requestsAfterClose: 0, callbacksAfterClose: 0 });
  } finally { await page.close(); }
});

const closeSequences = themes.flatMap(theme => [false, true].map(together => ({ theme, together })));

test.each(closeSequences)('Select and modal closure preserve the top layer in $theme (together: $together)', async ({ theme, together }) => {
  const page = await openHome(theme, 'en');
  try {
    await expectOverlayMotion(page, infoCard, true, () => projectInformation(page).press('Enter'));
    await expectOverlayMotion(page, liveSelect, false, () => page.locator(infoCard).getByRole('combobox').press('ArrowDown'));
    await ui(page.locator(liveSelect)).toHaveCSS('scale', 'none');
    const proof = await page.evaluate(async together => {
      const exiting = async (selector: string) => {
        const deadline = performance.now() + 1000;
        do {
          const surface = document.querySelector<HTMLElement>(selector);
          if (surface) return surface;
          await new Promise(requestAnimationFrame);
        } while (performance.now() < deadline);
        throw new Error(`Missing exit for ${selector}`);
      };
      const escape = () => document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      if (together) {
        const close = document.querySelector<HTMLElement>('.project-info-modal .helpra-modal__close');
        if (!close) throw new Error('Missing modal close button');
        close.click();
      } else escape();
      const popup = await exiting('.helpra-select__listbox[data-overlay-exit]');
      const animation = popup.getAnimations()[0];
      if (!animation) throw new Error('Missing Select exit animation');
      animation.pause();
      animation.currentTime = 20;
      if (!together) escape();
      const modal = await exiting('.helpra-modal-backdrop[data-overlay-exit]');
      const rect = popup.getBoundingClientRect();
      const inert = popup.inert && modal.inert;
      // Temporarily include both visuals in hit testing to read the browser's top-layer order.
      popup.inert = modal.inert = false;
      popup.style.pointerEvents = modal.style.pointerEvents = 'auto';
      const top = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      const proof = { inert, aboveScrim: popup.contains(top), opacity: Number(getComputedStyle(popup).opacity) };
      popup.inert = modal.inert = true;
      popup.style.removeProperty('pointer-events');
      modal.style.removeProperty('pointer-events');
      return proof;
    }, together);
    expect(proof.inert).toBe(true);
    expect(proof.aboveScrim).toBe(true);
    expect(proof.opacity).toBeGreaterThan(0.9);
    await ui(projectInformation(page)).toBeFocused();
  } finally { await page.close(); }
});

test.each(setups)('Home motion in $theme and $language', async ({ theme, language }) => {
  const page = await browser.newPage({ colorScheme: theme, locale: language, viewport: { width: 1360, height: 900 } });
  try {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await page.addInitScript(({ theme, language }) => {
      localStorage.setItem('helpra-design-ui-theme', theme);
      localStorage.setItem('helpra.ui.language', language);
    }, { theme, language });
    await page.goto(service.controlOrigin);
    await ui(page.locator('html')).toHaveAttribute('data-theme', theme);
    await ui(page.locator('html')).toHaveAttribute('lang', language);
    const ru = language === 'ru';
    const project = page.locator('.project-accordion-item').first();
    const disclosure = project.getByRole('button', { name: ru ? /^Список холстов проекта:/ : /^Project canvas list:/ });
    const panel = project.locator('.project-reveal');
    await ui(panel).toHaveAttribute('inert');

    for (const expanding of [true, false]) {
      const { first, last, frames, timing, chevronMuted } = await disclosureFrames(disclosure);
      expect(first?.rotate).toBe(expanding ? 'none' : '90deg');
      expect(last?.rotate).toBe(expanding ? '90deg' : 'none');
      const duration = expanding ? '0.16s' : '0.135s';
      const easing = expanding ? 'cubic-bezier(0.22, 1, 0.36, 1)' : 'cubic-bezier(0.4, 0, 1, 1)';
      expect(timing).toEqual([duration, easing, 'linear', duration, easing]);
      expect(chevronMuted).toBe(true);
      expect(frames.every(frame => frame.translate === 'none')).toBe(true);
      expect(frames.some(frame => frame.opacity > 0 && frame.opacity < 1)).toBe(true);
      expect(frames.some(frame => !['none', '0deg', '90deg'].includes(frame.rotate))).toBe(true);
      expect(new Set(frames.map(frame => frame.height)).size).toBeGreaterThan(2);
      expect(new Set(frames.map(frame => frame.neighborTop)).size).toBeGreaterThan(2);
      await ui(disclosure).toHaveAttribute('aria-expanded', String(expanding));
      if (expanding) {
        const rows = panel.getByRole('button', { name: ru ? /^Открыть холст/ : /^Open canvas/ });
        expect(await rows.count()).toBeGreaterThan(0);
        for (const row of await rows.all()) await ui(row).not.toContainText(/\bOpen\b|Открыть/);
      } else {
        await ui(panel).toHaveAttribute('aria-hidden', 'true');
        await ui(panel).toHaveCSS('pointer-events', 'none');
        await ui(panel.getByRole('button')).toHaveCount(0);
      }
    }

    for (const expanded of ['true', 'false', 'true']) {
      await disclosure.click();
      await ui(disclosure).toHaveAttribute('aria-expanded', expanded);
    }
    await ui(panel.locator('.project-reveal-content')).toHaveCSS('opacity', '1');
    await ui(panel.getByRole('list', { name: /холсты проекта|canvases in/i })).toBeVisible();

    const add = page.getByRole('button', { name: ru ? 'Добавить' : 'Add', exact: true });
    const menu = page.getByRole('menu', { name: ru ? 'Действия с проектами' : 'Project actions' });
    await expectOverlayMotion(page, liveMenu, false, () => add.press('ArrowDown'));
    await expectCompactPopup(menu, theme, 'lift');
    await ui(menu).toHaveCSS('position', 'fixed');
    await ui(menu).toHaveAttribute('data-theme', theme);
    const [anchorBox, menuBox] = await Promise.all([add.boundingBox(), menu.boundingBox()]);
    if (!anchorBox || !menuBox) throw new Error('Missing menu anchor geometry');
    expect(menuBox.x + menuBox.width).toBeCloseTo(anchorBox.x + anchorBox.width, 0);
    await expectOverlayMotion(page, closingMenu, false, () => page.keyboard.press('Escape'), true);
    await ui(add).toBeFocused();
    await ui(page.locator(closingMenu)).toHaveCount(0);

    const info = project.getByRole('button', { name: ru ? /^Информация о проекте:/ : /^Project information:/ });
    const mcp = page.getByTestId('home-mcp-settings-btn');
    const newProject = ru ? 'Новый проект' : 'New project';
    const openNewProject = async () => {
      await add.press('ArrowDown');
      await menu.getByRole('menuitem', { name: newProject }).press('Enter');
    };
    await checkDialog(page, 'Helpra Studio', '.project-info-properties', info, () => info.click(), theme);
    await checkDialog(page, newProject, 'form.dialog-body', add, openNewProject, theme);
    await checkDialog(page, ru ? 'Настройки MCP' : 'MCP settings', '.mcp-dialog-body', mcp, () => mcp.click(), theme);

    const projectInfo = page.getByRole('dialog', { name: 'Helpra Studio' });
    await expectOverlayMotion(page, infoCard, true, () => info.press('Enter'));
    await ui(projectInfo).toHaveCSS('scale', 'none');
    const select = projectInfo.getByRole('combobox');
    await expectOverlayMotion(page, liveSelect, false, () => select.press('ArrowDown'));
    await expectCompactPopup(page.locator(liveSelect), theme);
    await expectOverlayMotion(page, '.helpra-select__listbox[data-overlay-exit]', false, () => select.press('Escape'), true);
    await ui(select).toBeFocused();
    await page.keyboard.press('Escape');
    await ui(page.locator(closingModal)).toBeAttached();
    await expectOverlayMotion(page, infoCard, true, () => info.click());
    await ui(projectInfo).toBeVisible();
    await ui(page.locator(closingModal)).toHaveCount(0);
    await page.keyboard.press('Escape');

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await ui(page.locator('[data-overlay-exit]')).toHaveCount(0);
    await disclosure.click();
    await ui(panel).toHaveCSS('transition-duration', '0s');
    await ui(panel.locator('.project-expanded-body')).toHaveCount(0);
    await ui(project.locator('.project-chevron')).toHaveCSS('transition-duration', '0s');
    await add.press('ArrowDown');
    await ui(menu).toHaveCSS('scale', 'none');
    await page.keyboard.press('Escape');
    await info.press('Enter');
    await ui(projectInfo).toHaveCSS('scale', 'none');
    await page.keyboard.press('Escape');
    await ui(projectInfo).toHaveCount(0);
    await ui(page.locator('[data-overlay-exit]')).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally { await page.close(); }
});

async function checkDialog(page: Page, title: string, content: string, opener: Locator,
  open: () => Promise<void>, theme: typeof themes[number]) {
  const card = page.getByRole('dialog', { name: title, exact: true }).filter({ has: page.locator(content) });
  await expectOverlayMotion(page, `[data-modal-id]:has(${content})`, true, open);
  await expectCompactPopup(card, theme, 'modal');
  await expectOverlayMotion(page, `${closingModal} > .helpra-modal`, true, () => page.keyboard.press('Escape'), true);
  await ui(opener).toBeFocused();
  await ui(card).toHaveCount(0);
  await ui(page.locator(closingModal)).toHaveCount(0);
}

async function tabPanelLinks(tabs: Locator) {
  return tabs.getByRole('tab').evaluateAll(items => items.map(tab => {
    const id = tab.getAttribute('aria-controls') ?? '';
    const panel = document.getElementById(id);
    const active = tab.getAttribute('aria-selected') === 'true';
    if (!panel || panel.getAttribute('role') !== 'tabpanel' || panel.getAttribute('aria-labelledby') !== tab.id ||
        panel.hasAttribute('hidden') === active || !active && panel.childElementCount) {
      throw new Error('Invalid tab and tabpanel ownership');
    }
    return id;
  }));
}

async function validateDuringPanelMotion(tabs: Locator) {
  return tabs.evaluate(async rail => {
    const nextFrame = () => new Promise(requestAnimationFrame);
    const deadline = performance.now() + 2000;
    const find = (selector: string) => rail.parentElement?.querySelector<HTMLElement>(selector);
    const [create, existing] = rail.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    const form = rail.closest('form');
    const name = find('.project-mode-fields input');
    if (!create || !existing || !form || !(name instanceof HTMLInputElement)) throw new Error('Missing project form');
    name.value = 'fixture-sensitive-field';
    name.name = 'fixtureField';
    const observe = async () => {
      do {
        const panel = find('.project-mode-fields');
        const live = panel?.querySelector<HTMLElement>('.motion-tab-content:not(.motion-tab-outgoing)');
        const leaving = panel?.querySelector<HTMLElement>('.motion-tab-outgoing');
        const fade = live?.getAnimations()[0];
        if (panel && live && leaving && fade) return { panel, live, leaving, fade };
        await nextFrame();
      } while (performance.now() < deadline);
      throw new Error('Missing project panel transition');
    };
    existing.click();
    const first = await observe();
    const leavingFade = first.leaving.getAnimations()[0];
    if (!leavingFade) throw new Error('Missing outgoing panel animation');
    for (const animation of [first.fade, leavingFade]) animation.pause();
    await Promise.all([first.fade.ready, leavingFade.ready]);
    first.fade.currentTime = leavingFade.currentTime = 23;
    const height = first.panel.getAnimations()[0];
    if (!height) throw new Error('Missing panel sizing animation');
    height.pause();
    height.currentTime = 100;
    const fields = [...first.leaving.querySelectorAll('input')];
    const masked = fields.some(input => input.disabled && /^•+$/.test(input.value));
    const snapshotSafe = first.leaving.inert && first.leaving.getAttribute('aria-hidden') === 'true' && masked &&
      !fields.some(input => input.value.includes('fixture-sensitive-field')) && !new FormData(form).has('fixtureField');
    form.requestSubmit();
    await nextFrame();
    await nextFrame();
    const notice = first.panel.querySelector('.missing-ds-banner');
    const errorFits = !!notice && notice.getBoundingClientRect().bottom <= first.panel.getBoundingClientRect().bottom + 0.5
      && getComputedStyle(first.panel).overflow !== 'clip';
    const layer = (element: Element) => {
      const { opacity, zIndex, position } = getComputedStyle(element);
      return { opacity: Number(opacity), depth: Number(zIndex), position };
    };
    const paint = (create: HTMLElement, existing: HTMLElement, panel: HTMLElement) => ({
      create: layer(create),
      existing: layer(existing),
      isolation: getComputedStyle(panel).isolation,
    });
    const before = paint(first.leaving, first.live, first.panel);
    create.click();
    await nextFrame();
    const second = await observe();
    const leavingAgain = second.leaving.getAnimations()[0];
    if (!leavingAgain) throw new Error('Missing reversed exit');
    for (const animation of [second.fade, leavingAgain]) {
      animation.pause();
      animation.currentTime = 0;
    }
    const after = paint(second.live, second.leaving, second.panel);
    second.fade.finish();
    return { snapshotSafe, errorFits, before, after };
  });
}

async function sampleThirdTab(panel: Locator) {
  return panel.evaluate(async dialog => {
    const [first, second, third] = dialog.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    if (!first || !second || !third || first.getAttribute('aria-selected') !== 'true') throw new Error('Missing MCP tabs');
    const capture = async (time: number, outgoingCount: number) => {
      const deadline = performance.now() + 2000;
      do {
        const content = dialog.querySelector('.motion-tab-content:not(.motion-tab-outgoing)');
        const outgoing = [...dialog.querySelectorAll('.motion-tab-outgoing')];
        const layers = content ? [content, ...outgoing] : [];
        const animations = layers.flatMap(element => element.getAnimations());
        if (outgoing.length === outgoingCount && animations.length === layers.length && layers.length) {
          for (const animation of animations) { animation.pause(); animation.currentTime = time; }
          const styles = layers.map(element => getComputedStyle(element));
          return {
            alpha: styles.map(style => Number(style.opacity)),
            depths: styles.map(style => Number(style.zIndex)),
            finish: () => animations[0]?.finish(),
          };
        }
        await new Promise(requestAnimationFrame);
      } while (performance.now() < deadline);
      throw new Error('Missing MCP panel transition');
    };
    second.click();
    const before = await capture(23, 1);
    third.click();
    const after = await capture(0, 2);
    after.finish();
    return { before: before.alpha, after: after.alpha, beforeDepth: before.depths, afterDepth: after.depths };
  });
}

test.each(setups)('Existing project and MCP tabs slide from their first frame in $theme and $language', async ({ theme, language }) => {
  const page = await openHome(theme, language);
  try {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    const add = page.getByRole('button', { name: language === 'ru' ? 'Добавить' : 'Add', exact: true });
    const title = language === 'ru' ? 'Открыть существующий' : 'Register existing';
    const existingItem = page.getByRole('menuitem', { name: title });
    await add.press('ArrowDown');
    await ui(existingItem).toBeVisible();
    const checkEntrance = page.evaluate(async () => {
      const animate = Element.prototype.animate;
      const { card, animation } = await new Promise<{ card: Element; animation: Animation }>((resolve, reject) => {
        const timeout = setTimeout(() => {
          Element.prototype.animate = animate;
          reject(new Error('Missing ProjectDialog entrance'));
        }, 10_000);
        Element.prototype.animate = function (this: Element, ...args: Parameters<Element['animate']>) {
          const animation = animate.apply(this, args);
          if (this.matches('.helpra-modal:has(.dialog-mode-tabs)')) {
            clearTimeout(timeout);
            Element.prototype.animate = animate;
            animation.pause();
            resolve({ card: this, animation });
          }
          return animation;
        };
      });
      await animation.ready;
      const pill = card.querySelector('[role="tablist"] .sliding-pill');
      const tab = card.querySelector('[role="tablist"] [aria-selected="true"]');
      if (!pill || !tab) throw new Error('Missing first-frame selection');
      const snapshot = () => {
        const box = pill.getBoundingClientRect();
        const target = tab.getBoundingClientRect();
        return { width: box.width, error: Math.max(...(['top', 'left', 'width', 'height'] as const)
          .map(key => Math.abs(box[key] - target[key]))), scale: getComputedStyle(card).scale };
      };
      animation.currentTime = 0;
      const first = snapshot();
      animation.currentTime = 60;
      const middle = snapshot();
      animation.finish();
      return { first, middle };
    });
    const [entrance] = await Promise.all([checkEntrance, existingItem.press('Enter')]);
    expect(entrance.first.scale).toBe('0.982');
    expect(entrance.first.width).toBeGreaterThan(30);
    expect(entrance.first.error).toBeLessThan(0.1);
    expect(entrance.middle.error).toBeLessThan(0.1);

    const dialog = page.getByRole('dialog', { name: title });
    const tabs = dialog.getByRole('tablist');
    const [create, existing] = await tabs.getByRole('tab').all();
    if (!create || !existing) throw new Error('Missing project mode tabs');
    const pill = tabs.locator('.sliding-pill');
    await ui(pill).toHaveCSS('border-width', '0px');
    const projectLinks = await tabPanelLinks(tabs);
    await create.click();
    await expectSelectionAligned(tabs);
    await ui(dialog.locator('.motion-tab-outgoing')).toHaveCount(0);
    const proof = await validateDuringPanelMotion(tabs);
    expect(proof.snapshotSafe).toBe(true);
    expect(proof.errorFits).toBe(true);
    expect(proof.before.create.opacity).toBe(0.8);
    expect(proof.before.existing.opacity).toBe(0.2);
    expect(proof.before.create.position).toBe('absolute');
    expect(proof.before.existing.position).toBe('relative');
    expect(proof.before.isolation).toBe('isolate');
    expect(proof.before.create.depth).toBeGreaterThan(proof.before.existing.depth);
    expect(proof.after).toEqual({
      ...proof.before,
      create: { ...proof.before.create, position: 'relative' },
      existing: { ...proof.before.existing, position: 'absolute' },
    });
    await ui(dialog.locator('.motion-tab-outgoing')).toHaveCount(0);
    await expectSelectionMotion(tabs, () => existing.click(), '.project-mode-fields');
    await dialog.getByRole('button', { name: language === 'ru' ? 'Открыть' : 'Open', exact: true }).click();
    const folderError = dialog.getByText(language === 'ru' ? 'Укажите путь к папке.' : 'Enter a folder path.', { exact: true });
    await ui(folderError).toBeVisible();
    await expectSelectionMotion(tabs, () => existing.press('ArrowLeft'), '.project-mode-fields');
    await ui(folderError).toHaveCount(0);
    await ui(create).toBeFocused();
    expect(await tabPanelLinks(tabs)).toEqual(projectLinks);
    await ui(create).toHaveCSS('outline-width', '1px');
    await page.setViewportSize({ width: 340, height: 530 });
    await expectSelectionAligned(tabs);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await create.press('ArrowRight');
    await expectSelectionAligned(tabs);
    await ui(existing).toBeFocused();
    expect(await dialog.locator('.project-mode-fields').evaluate((panel) => panel.getAnimations({ subtree: true }).length)).toBe(0);
    expect(await pill.evaluate(node => node.getAnimations().length)).toBe(0);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expectSelectionMotion(tabs, () => existing.press('Home'), '.project-mode-fields');
    await page.evaluate(next => {
      const key = 'helpra.ui.language';
      localStorage.setItem(key, next);
      window.dispatchEvent(new StorageEvent('storage', { key, newValue: next }));
    }, language === 'en' ? 'ru' : 'en');
    const translatedTabs = page.locator('.dialog-mode-tabs').getByRole('tablist');
    await ui(translatedTabs.getByRole('tab', { selected: true })).toHaveText(language === 'en' ? 'Создать новый' : 'Create new');
    await expectSelectionAligned(translatedTabs);
    await page.keyboard.press('Escape');

    await page.getByTestId('home-mcp-settings-btn').press('Enter');
    const mcp = page.getByTestId('mcp-settings-dialog');
    await ui(mcp).toBeVisible();
    const mcpTabs = mcp.getByRole('tablist');
    const mcpLinks = await tabPanelLinks(mcpTabs);
    const thirdPanel = await sampleThirdTab(mcp);
    expect(thirdPanel.before).toEqual([0.2, 0.8]);
    expect(thirdPanel.after).toEqual([0, ...thirdPanel.before]);
    expect(thirdPanel.afterDepth.slice(1)).toEqual(thirdPanel.beforeDepth);
    const [incomingDepth, previousDepth, oldestDepth] = thirdPanel.afterDepth;
    if (incomingDepth === undefined || previousDepth === undefined || oldestDepth === undefined) {
      throw new Error('Missing one of the three panel layers');
    }
    expect(incomingDepth).toBeLessThan(previousDepth);
    expect(previousDepth).toBeLessThan(oldestDepth);
    await ui(mcp.locator('.motion-tab-outgoing')).toHaveCount(0);
    await expectSelectionMotion(mcpTabs, () => mcp.getByRole('tab', { name: 'Codex' }).click(), '.mcp-dialog-body [role="tabpanel"]:not([hidden]) .motion-tab-panel');
    await expectSelectionMotion(mcpTabs, () => mcp.getByRole('tab', { name: 'Codex' }).press('End'), '.mcp-dialog-body [role="tabpanel"]:not([hidden]) .motion-tab-panel');
    await ui(mcp.getByRole('tab', { name: 'JSON' })).toBeFocused();
    expect(await tabPanelLinks(mcpTabs)).toEqual(mcpLinks);
    expect(errors).toEqual([]);
  } finally { await page.close(); }
});
