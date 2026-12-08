import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { unzipSync } from 'fflate';
import { test, expect } from './fixture.js';

test('source export downloads by an ordinary link and contains the declared project bytes', async ({ design, page }) => {
 test.setTimeout(60000);
 await page.goto(`${design.controlOrigin}/?workingCopyId=${design.workingCopyId}`);
 await expect(page.locator('.workspace')).toBeVisible();
 await page.getByRole('button', { name: 'Экспорт', exact: true }).click();
 const downloaded = page.waitForEvent('download', { timeout: 30_000 });
 await page.getByRole('button', { name: 'Пакет исходников (HTML/CSS)', exact: true }).click();
 const file = await downloaded, filename = await file.path();
 expect(file.suggestedFilename()).toBe('project-source.zip');
 const href = file.url();
 expect(href).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/source-exports\//);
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
