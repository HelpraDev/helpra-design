import { chromium, expect as ui } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'vite';
import { test } from 'vitest';
import type { RecentItem } from '../../src/contracts/recents.js';
import { createDemoProject } from '../../src/project/demo.js';
import { createService } from '../../src/service/index.js';

test('Home drops legacy design systems when the cached catalog cannot be refreshed and restores them after recovery', async () => {
  const root = await mkdtemp(join(tmpdir(), 'helpra-home-collections-'));
  let service: Awaited<ReturnType<typeof createService>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const uiDir = join(root, 'ui');
    const project = join(root, 'project');
    await build({ configFile: 'vite.ui.config.ts', logLevel: 'silent', build: { outDir: uiDir } });
    await createDemoProject(project);
    service = await createService({ stateDir: join(root, 'state'), uiDir, controlPort: 0, previewPort: 0 });
    await service.workspace.openProject({ rootPath: project });
    const { systemId } = await service.workspace.registerDesignSystem({ rootPath: join(project, 'design-system') });
    const legacy = { kind: 'design_system', systemId, name: 'Legacy system', openedAt: '2026-01-01T00:00:00Z' } satisfies RecentItem;
    browser = await chromium.launch();
    const page = await browser.newPage();
    await page.addInitScript(item => localStorage.setItem('helpra-design-recents', JSON.stringify([item])), legacy);
    const catalogPath = '**/design_list_design_systems';
    let catalogOffline = false;
    await page.route(catalogPath, route => catalogOffline
      ? route.fulfill({ status: 503, json: { ok: false, error: { code: 'service_unavailable', message: 'Catalog unavailable' } } })
      : route.continue());

    await page.goto(service.controlOrigin);
    const legacyCard = page.locator('.recent-card-title').getByText(legacy.name, { exact: true });
    const openProject = page.locator('.project-row-main');
    const home = page.locator('.brand-home');
    await ui(legacyCard).toBeVisible();

    catalogOffline = true;
    await openProject.click();
    const failedRefresh = page.waitForResponse(response => response.url().endsWith('/design_list_design_systems') && response.status() === 503);
    await home.click();
    await failedRefresh;
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await ui(legacyCard).toHaveCount(0);

    catalogOffline = false;
    await openProject.click();
    await home.click();
    await ui(legacyCard).toBeVisible();
  } finally {
    try { await browser?.close(); }
    finally {
      try { await service?.close(); }
      finally { await rm(root, { recursive: true, force: true }); }
    }
  }
});
