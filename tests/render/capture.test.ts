import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { chromium, type Browser } from '@playwright/test';
import { unzipSync } from 'fflate';
import { PDFDocument } from 'pdf-lib';
import { renderHarness } from './harness.js';
import { boundedRect, pngDimensions } from '../../src/render/capture.js';

const evidenceDir = process.env.HELPRA_RENDER_EVIDENCE ?? path.join(tmpdir(), 'helpra-render-evidence');
describe('scenario capture and portable exports', () => {
 let h: Awaited<ReturnType<typeof renderHarness>>;
 let browser: Browser;
 beforeAll(async () => { h = await renderHarness(); browser = await chromium.launch(); await mkdir(evidenceDir, { recursive: true }); });
 afterAll(async () => { await browser?.close(); await h?.close(); });
 it('captures 1/2/3 pixel scales once and validates logical crop bounds against actual pixels', async () => {
  const board = h.topology.artboards[0]?.value; if (!board) throw new Error('Fixture missing');
  const base = { workingCopyId: h.project.workingCopyId, artboardId: board.id, viewport: { width: 400, height: 300 } };
  const captures = [];
  for (const scale of [1, 2, 3] as const) {
   const capture = await h.renderer.captureArtboard({ ...base, scale });
   expect([capture.width, capture.height]).toEqual([400 * scale, 300 * scale]);
   expect(capture.mode).toBe('scenario-replay'); expect(capture.contentRevision).toBeTruthy();
   const resource = await h.renderer.readResource(capture.resource.id);
   expect(pngDimensions(resource.bytes)).toEqual({ width: capture.width, height: capture.height });
   await writeFile(path.join(evidenceDir, `viewport-${scale}x.png`), resource.bytes);
   captures.push(capture);
  }
  const renderId = captures[1]?.renderId; if (!renderId) throw new Error('Missing capture');
  const region = await h.renderer.captureRegion({ workingCopyId: h.project.workingCopyId, renderId, rect: { x: 40, y: 70, width: 100, height: 80 }, scale: 2 });
  expect([region.width, region.height]).toEqual([200, 160]);
  const wholeBytes = await h.renderer.readResource(captures[1]?.resource.id ?? '');
  const cropBytes = await h.renderer.readResource(region.resource.id);
  const page = await browser.newPage();
  const equalPixels = await page.evaluate(async ({ whole, crop }) => {
   const decode = async (bytes: number[]): Promise<OffscreenCanvas> => { const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/png' })); const canvas = new OffscreenCanvas(bitmap.width, bitmap.height); canvas.getContext('2d')?.drawImage(bitmap, 0, 0); return canvas; };
   const a = await decode(whole), b = await decode(crop);
   const left = a.getContext('2d')?.getImageData(80, 140, 200, 160).data;
   const right = b.getContext('2d')?.getImageData(0, 0, 200, 160).data;
   return Boolean(left && right && left.length === right.length && left.every((value, index) => value === right[index]));
  }, { whole: Array.from(wholeBytes.bytes), crop: Array.from(cropBytes.bytes) });
  expect(equalPixels).toBe(true); await page.close();
  await writeFile(path.join(evidenceDir, 'region-2x.png'), cropBytes.bytes);
  await writeFile(path.join(evidenceDir, 'capture-metadata.json'), JSON.stringify({ captures, region }, null, 2));
  await expect(h.renderer.captureRegion({ workingCopyId: h.project.workingCopyId, renderId, rect: { x: -1, y: 0, width: 2, height: 2 } })).rejects.toMatchObject({ code: 'invalid_input' });
  expect(boundedRect({ x: 0, y: 0, width: 20, height: 10 }, { width: 100, height: 100 }, 4)).toEqual({ x: 0, y: 0, width: 24, height: 14 });
 });
 it('exports valid PNG ZIP and raster PDF with one revision and preserved order', async () => {
  const ids = h.topology.artboards.slice(0, 2).map(({ value }) => value.id);
  const input = { workingCopyId: h.project.workingCopyId, scope: { kind: 'artboards' as const, ids } };
  const png = await h.renderer.exportProject({ ...input, format: 'png', scale: 2 });
  const zip = await h.renderer.readResource(png.files[0]?.resource.id ?? '');
  const entries = unzipSync(zip.bytes);
  expect(Object.keys(entries)).toContain('mapping.json');
  expect(png.mapping.map((item) => item.artboardId)).toEqual(ids);
  for (const map of png.mapping) expect(pngDimensions(entries[map.file] ?? new Uint8Array()).width).toBeGreaterThan(0);
  const pdf = await h.renderer.exportProject({ ...input, format: 'pdf' });
  expect(pdf.contentRevision).toBe(png.contentRevision);
  const pdfBytes = await h.renderer.readResource(pdf.files[0]?.resource.id ?? '');
  const document = await PDFDocument.load(pdfBytes.bytes);
  expect(document.getPageCount()).toBeGreaterThanOrEqual(2);
  expect(pdf.warnings.some((item) => item.code === 'export_raster_pdf')).toBe(true);
  await writeFile(path.join(evidenceDir, 'artboards.png.zip'), zip.bytes);
  await writeFile(path.join(evidenceDir, 'artboards.pdf'), pdfBytes.bytes);
 });
 it('opens the built React export on an ordinary static server and keeps real button interaction without editor SDK', async () => {
  const board = h.topology.artboards.find(({ value }) => value.entrypoint.kind === 'react')?.value; if (!board) throw new Error('Fixture missing');
  const result = await h.renderer.exportProject({ workingCopyId: h.project.workingCopyId, format: 'html', scope: { kind: 'artboards', ids: [board.id] } });
  const resource = await h.renderer.readResource(result.files[0]?.resource.id ?? '');
  const entries = unzipSync(resource.bytes);
  for (const [name, bytes] of Object.entries(entries)) {
   if (/\.(html|js)$/.test(name)) expect(new TextDecoder().decode(bytes)).not.toContain('__HELPRA_DESIGN_INSPECT__');
  }
  const server = createServer((req, res) => {
   const route = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/').slice(1) || 'index.html';
   const bytes = entries[route]; if (!bytes) { res.writeHead(404); res.end(); return; }
   res.setHeader('Content-Type', route.endsWith('.html') ? 'text/html' : route.endsWith('.css') ? 'text/css' : route.endsWith('.js') ? 'text/javascript' : route.endsWith('.svg') ? 'image/svg+xml' : 'application/octet-stream'); res.end(bytes);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Static port missing');
  const page = await browser.newPage();
  const requests: string[] = []; page.on('request', (request) => requests.push(request.url()));
  try {
   await page.goto(`http://127.0.0.1:${address.port}/${result.mapping[0]?.file}`);
   await page.getByRole('button', { name: 'Create project' }).click();
   expect(await page.evaluate(async () => Promise.all(Array.from(document.images).map((image) => image.decode().then(() => true).catch(() => false))))).not.toContain(false);
   expect(await page.locator('[data-design-id="notice"]').innerText()).toContain('Project created');
   expect(requests.every((url) => new URL(url).port === String(address.port))).toBe(true);
   await page.screenshot({ path: path.join(evidenceDir, 'offline-react-interaction.png') });
  } finally { await page.close(); await new Promise<void>((resolve) => server.close(() => resolve())); }
  await writeFile(path.join(evidenceDir, 'interactive-html.zip'), resource.bytes);
  // The durable project export is copied outside disposable render cache.
  const exportedFolder = path.join(h.root, 'exports', result.id, result.files[0]?.name ?? '');
  expect((await readFile(exportedFolder)).byteLength).toBe(resource.bytes.byteLength);
 });
});

describe('explicit read-only capture annotations', () => {
 it('renders real badges only when requested and snapshots one annotation provider per export batch', async () => {
  const h = await renderHarness();
  const browser = await chromium.launch();
  try {
   let snapshots = 0;
   h.renderer.setAnnotationProvider(async () => {
    snapshots++;
    return {
     scenes: (board) => [{ theme: board.theme, scenario: board.scenario.id, viewport: board.viewport }],
     resolve: async () => ({ annotations: [{ rect: { x: 30, y: 30, width: 100, height: 50 }, label: '1', threadId: 'thread-test', threadVersion: 2 }], warnings: [] }),
    };
   });
   const board = h.topology.artboards[0]?.value; if (!board) throw new Error('Fixture missing');
   const entry = path.join(h.root, board.entrypoint.path), html = await readFile(entry, 'utf8');
   await writeFile(entry, html.replace('</head>', '<style>body{position:relative;margin:30px;transform:translate(10px,7px)}::backdrop{background:rgb(0,0,0)!important;backdrop-filter:blur(5px)!important}</style></head>'));
   const request = { workingCopyId: h.project.workingCopyId, artboardId: board.id, viewport: { width: 400, height: 300 } };
   const clean = await h.renderer.captureArtboard(request);
   expect(clean.annotations).toBeUndefined(); expect(snapshots).toBe(0);
   const annotated = await h.renderer.captureArtboard({ ...request, annotations: true });
   expect(annotated.annotations?.[0]).toMatchObject({ label: '1', threadId: 'thread-test', threadVersion: 2 });
   expect(snapshots).toBe(1);
   const resource = await h.renderer.readResource(annotated.resource.id);
   const cleanResource = await h.renderer.readResource(clean.resource.id);
   const page = await browser.newPage();
   const pixel = await page.evaluate(async (bytes) => { const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/png' })); const canvas = new OffscreenCanvas(bitmap.width, bitmap.height); const context = canvas.getContext('2d'); context?.drawImage(bitmap, 0, 0); return Array.from(context?.getImageData(30, 40, 1, 1).data ?? []); }, Array.from(resource.bytes));
   expect(pixel.slice(0, 3)).toEqual([220, 38, 38]);
   const outsideEqual = await page.evaluate(async ({ clean, annotated }) => {
    const pixel = async (bytes: number[]): Promise<number[]> => { const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/png' })); const canvas = new OffscreenCanvas(bitmap.width, bitmap.height); const context = canvas.getContext('2d'); context?.drawImage(bitmap, 0, 0); return Array.from(context?.getImageData(300, 250, 1, 1).data ?? []); };
    return JSON.stringify(await pixel(clean)) === JSON.stringify(await pixel(annotated));
   }, { clean: Array.from(cleanResource.bytes), annotated: Array.from(resource.bytes) });
   expect(outsideEqual).toBe(true); await page.close();
   await writeFile(path.join(evidenceDir, 'annotated-artboard.png'), resource.bytes);
   const ids = h.topology.artboards.slice(0, 2).map(({ value }) => value.id);
   const output = await h.renderer.exportProject({ workingCopyId: h.project.workingCopyId, format: 'png', scope: { kind: 'artboards', ids }, annotations: true });
   expect(output.mapping).toHaveLength(2); expect(snapshots).toBe(2);
  } finally { await browser.close(); await h.close(); }
 });
});
