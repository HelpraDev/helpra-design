import { chromium, expect as ui } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postcss from 'postcss';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build } from 'vite';
import { afterEach, expect, test, vi } from 'vitest';
import { createService } from '../../src/service/index.js';
import { scheduleStartupRelease, StartupSplash } from '../../src/ui/StartupSplash.js';

afterEach(() => vi.useRealTimers());

test('releases a stalled startup read after 15 seconds', () => {
  vi.useFakeTimers();
  const release = vi.fn();
  scheduleStartupRelease(release);

  vi.advanceTimersByTime(14_999);
  expect(release).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(release).toHaveBeenCalledTimes(1);
});

test('cancels the startup deadline on completion or unmount', () => {
  vi.useFakeTimers();
  const release = vi.fn();
  const cancel = scheduleStartupRelease(release);

  cancel();
  expect(vi.getTimerCount()).toBe(0);
  vi.runAllTimers();
  expect(release).not.toHaveBeenCalled();
});

test('mounts an empty live region and keeps the wordmark decorative', () => {
  const markup = renderToStaticMarkup(createElement(StartupSplash, { pending: true }));

  expect(markup).toContain('role="status" aria-live="polite" aria-atomic="true"></div>');
  expect(markup).toContain('class="startup-splash" hidden="" aria-hidden="true"');
  expect(markup).not.toMatch(/Connecting|Подключение|<button/);
});

test('updates the mounted live region with loading text and clears it when Home is ready', async () => {
  const root = await mkdtemp(join(tmpdir(), 'helpra-startup-status-'));
  const uiDir = join(root, 'ui');
  let service: Awaited<ReturnType<typeof createService>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let release = () => {};
  const pending = new Promise<void>(resolve => { release = resolve; });
  try {
    await build({ configFile: 'vite.ui.config.ts', logLevel: 'silent', build: { outDir: uiDir } });
    service = await createService({ stateDir: join(root, 'state'), uiDir, controlPort: 0, previewPort: 0 });
    browser = await chromium.launch();
    const page = await browser.newPage();
    await page.route('**/design_list_projects', async route => { await pending; await route.continue(); });
    await page.addInitScript(() => {
      const announcements: string[] = [];
      new MutationObserver(() => {
        const status = document.querySelector('.helpra-visually-hidden[role="status"][aria-atomic="true"]');
        if (!status && !announcements.length) return;
        const text = status?.textContent ?? '';
        if (announcements.at(-1) === text) return;
        announcements.push(text);
        document.documentElement.dataset.announcements = JSON.stringify(announcements);
      }).observe(document, { childList: true, characterData: true, subtree: true });
    });
    await page.goto(service.controlOrigin);
    const html = page.locator('html');
    await ui(html).toHaveAttribute('data-announcements', JSON.stringify(['', 'Загрузка…']));
    release();
    await ui(page.getByRole('heading', { name: 'Ваши проекты' })).toBeVisible();
    await ui(html).toHaveAttribute('data-announcements', JSON.stringify(['', 'Загрузка…', '']));
    await ui(page.locator('[role="status"][aria-atomic="true"].helpra-visually-hidden')).toHaveCount(0);
  } finally {
    release();
    try { await browser?.close(); }
    finally {
      try { await service?.close(); }
      finally { await rm(root, { recursive: true, force: true }); }
    }
  }
});

test('enables breathing and the exit transition only with a motion preference that allows them', () => {
  const stylesheet = postcss.parse(readFileSync(new URL('../../src/ui/startup-splash.css', import.meta.url), 'utf8'));
  const motionPreferences: string[] = [];
  stylesheet.walkDecls(/^(animation|transition)$/, ({ parent }) => {
    const media = parent?.parent;
    motionPreferences.push(media?.type === 'atrule' && media.name === 'media' ? media.params : 'always');
  });

  expect(motionPreferences).toEqual(Array<string>(2).fill('(prefers-reduced-motion: no-preference)'));
});
