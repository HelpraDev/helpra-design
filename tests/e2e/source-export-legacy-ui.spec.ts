import { test, expect, type Page } from '@playwright/test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { createDemoProject } from '../../src/project/index.js';
import { createService } from '../../src/service/index.js';

async function localEditor(page: Page) {
 const root = await mkdtemp(path.join(tmpdir(), 'source-legacy-ui-'));
 const projectRoot = path.join(root, 'project'); await createDemoProject(projectRoot);
 const service = await createService({ stateDir: path.join(root, 'state'), controlPort: 0, previewPort: 0 });
 try {
  const project = await service.workspace.openProject({ rootPath: projectRoot });
  await page.goto(`${service.controlOrigin}/?workingCopyId=${project.workingCopyId}`);
  await expect(page.locator('.workspace')).toBeVisible();
  await page.getByRole('button', { name: 'Экспорт', exact: true }).click();
  const source = page.getByRole('button', { name: 'Пакет исходников (HTML/CSS)', exact: true });
  return { source, async close() { await service.close(); await rm(root, { recursive: true, force: true }); } };
 } catch (error) { await service.close(); await rm(root, { recursive: true, force: true }); throw error; }
}

test('a local editor without spool downloads the existing small source export', async ({ page }) => {
 const seen: string[] = [];
 page.on('request', request => { const pathname = new URL(request.url()).pathname; if (pathname.startsWith('/api/operations/')) seen.push(pathname); });
 const editor = await localEditor(page);
 try {
  const download = page.waitForEvent('download', { timeout: 30_000 });
  await editor.source.click();
  const filename = await (await download).path();
  if (!filename) throw new Error('Fixture download unavailable');
  expect(seen).toContain('/api/operations/design_prepare_source_export');
  expect(seen).toContain('/api/operations/design_export');
  const entries = unzipSync(await readFile(filename));
  expect(entries['design.manifest.json']).toBeDefined();
  expect(Object.keys(entries).some(name => name.startsWith('.system/history/'))).toBe(true);
 } finally { await editor.close(); }
});

test('other preparation failures do not invoke the legacy export', async ({ page }) => {
 const seen: string[] = [];
 page.on('request', request => { const pathname = new URL(request.url()).pathname; if (pathname.startsWith('/api/operations/')) seen.push(pathname); });
 const editor = await localEditor(page);
 try {
  await page.route('**/api/operations/design_prepare_source_export', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ ok: false, error: { code: 'service_unavailable', message: 'Owned preparation failure' } }) }));
  await editor.source.click();
  await expect(page.getByText('Owned preparation failure', { exact: true })).toBeVisible();
  expect(seen).not.toContain('/api/operations/design_export');
 } finally { await editor.close(); }
});
