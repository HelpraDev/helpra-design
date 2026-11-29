import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { unzipSync } from 'fflate';
import { test, expect } from './fixture.js';

test('source export downloads by an ordinary link and contains the declared project bytes', async ({ design, page }) => {
 test.setTimeout(60000);
 await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}`);
 await page.getByLabel('Ключ доступа', { exact: true }).fill(design.token);
 await page.getByRole('button', { name: 'Подключиться', exact: true }).click();
 await expect(page.locator('.workspace')).toBeVisible();
 await page.getByRole('button', { name: 'Экспорт', exact: true }).click();
 const dialog = page.getByRole('dialog', { name: 'Экспорт проекта', exact: true });
 await dialog.getByLabel('Формат').selectOption('source');
 await expect(dialog.getByLabel('Область')).toBeDisabled();
 await expect(dialog.getByLabel('Область')).toHaveValue('project');
 await dialog.getByRole('button', { name: 'Подготовить экспорт', exact: true }).click();
 const link = dialog.getByRole('link', { name: 'project-source.zip' });
 await expect(link).toBeVisible({ timeout: 30000 });
 await dialog.screenshot({ path: test.info().outputPath('source-export-dialog.png') });
 const href = await link.getAttribute('href');
 expect(href).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/source-exports\//);
 if (!href) throw new Error('Fixture download link unavailable');
 const downloaded = page.waitForEvent('download'); await link.click();
 const file = await downloaded, filename = await file.path();
 if (!filename) throw new Error('Owned browser download was unavailable');
 const entries = unzipSync(await readFile(filename));
 const manifestBytes = entries['export-manifest.json'], projectBytes = entries['project/design.manifest.json'];
 if (!manifestBytes || !projectBytes) throw new Error('Archive is missing expected fixture members');
 const manifest: unknown = JSON.parse(Buffer.from(manifestBytes).toString('utf8'));
 expect(manifest).toMatchObject({ kind: 'helpra-portable-source', contentRevision: design.contentRevision });
 expect(createHash('sha256').update(projectBytes).digest('hex')).toBe(createHash('sha256').update(await readFile(`${design.projectRoot}/design.manifest.json`)).digest('hex'));
 const external = createServer((_request, response) => { response.writeHead(200, { 'Content-Type': 'text/html' }); response.end('<!doctype html><title>External fixture</title>'); });
 await new Promise<void>(resolve => external.listen(0, '127.0.0.2', resolve));
 try {
  const address = external.address(); if (!address || typeof address === 'string') throw new Error('External fixture unavailable');
  await page.goto(`http://127.0.0.2:${address.port}/`);
  await page.evaluate(url => { const element = document.createElement('a'); element.href = url; element.textContent = 'Open archive'; document.body.append(element); }, href);
  const navigation = page.waitForRequest(request => new URL(request.url()).pathname.startsWith('/api/source-exports/'));
  const crossDownload = page.waitForEvent('download'); await page.getByRole('link', { name: 'Open archive' }).click();
  expect((await (await navigation).allHeaders())['sec-fetch-site']).toBe('cross-site');
  const crossFile = await (await crossDownload).path(); if (!crossFile) throw new Error('Cross-site fixture download unavailable');
  expect(await readFile(crossFile)).toEqual(await readFile(filename));
 } finally { await new Promise<void>(resolve => external.close(() => resolve())); }
});
