import { expect } from '@playwright/test';
import { unzipSync } from 'fflate';
import { PDFDocument } from 'pdf-lib';
import { inflateSync } from 'node:zlib';

export function pngDimensions(bytes: Uint8Array): { width: number; height: number } {
  expect(Array.from(bytes.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  expect(Buffer.from(bytes.subarray(12, 16)).toString('ascii')).toBe('IHDR');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

export function zipEntries(bytes: Uint8Array): Record<string, Uint8Array> {
  const entries = unzipSync(bytes);
  expect(Object.keys(entries).length).toBeGreaterThan(0);
  for (const name of Object.keys(entries)) {
    expect(name).not.toMatch(/(^\/|(^|\/)\.\.(\/|$)|\\)/);
    expect(name).not.toMatch(/(^|\/)(\.env(?:\.|$)|node_modules|\.git)(\/|$)/);
  }
  return entries;
}

export async function pdfPages(bytes: Uint8Array): Promise<Array<{ width: number; height: number }>> {
  expect(Buffer.from(bytes.subarray(0, 5)).toString('ascii')).toBe('%PDF-');
  const pdf = await PDFDocument.load(bytes);
  expect(pdf.getPageCount()).toBeGreaterThan(0);
  return pdf.getPages().map((page) => ({ width: page.getWidth(), height: page.getHeight() }));
}

export function decodeJson(bytes: Uint8Array): unknown {
  return JSON.parse(new TextDecoder().decode(bytes));
}

function pngRgb(bytes: Uint8Array): { width: number; height: number; pixels: Uint8Array } {
  const { width, height } = pngDimensions(bytes);
  expect(bytes[24]).toBe(8);
  const channels = bytes[25] === 2 ? 3 : bytes[25] === 6 ? 4 : 0;
  expect(channels, 'Chromium screenshot uses RGB/RGBA PNG').toBeGreaterThan(0);
  expect(bytes[28], 'PNG is not interlaced').toBe(0);
  const buffer = Buffer.from(bytes);
  const chunks: Uint8Array[] = [];
  for (let offset = 8; offset < bytes.length;) {
    const length = buffer.readUInt32BE(offset);
    if (buffer.toString('ascii', offset + 4, offset + 8) === 'IDAT') chunks.push(bytes.subarray(offset + 8, offset + 8 + length));
    offset += length + 12;
  }
  const data = inflateSync(Buffer.concat(chunks));
  const stride = width * channels;
  const pixels = new Uint8Array(width * height * 3);
  let previous = new Uint8Array(stride);
  for (let row = 0; row < height; row++) {
    const offset = row * (stride + 1);
    const filter = data[offset];
    const current = Uint8Array.from(data.subarray(offset + 1, offset + 1 + stride));
    for (let col = 0; col < stride; col++) {
      const left = col >= channels ? current[col - channels] ?? 0 : 0;
      const above = previous[col] ?? 0;
      const corner = col >= channels ? previous[col - channels] ?? 0 : 0;
      const prediction = left + above - corner;
      const leftDistance = Math.abs(prediction - left), aboveDistance = Math.abs(prediction - above), cornerDistance = Math.abs(prediction - corner);
      const paeth = leftDistance <= aboveDistance && leftDistance <= cornerDistance ? left : aboveDistance <= cornerDistance ? above : corner;
      const addition = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? above : filter === 3 ? Math.floor((left + above) / 2) : filter === 4 ? paeth : undefined;
      if (addition === undefined) throw new Error('Unsupported PNG scanline filter');
      current[col] = ((current[col] ?? 0) + addition) & 255;
    }
    for (let x = 0; x < width; x++) pixels.set(current.subarray(x * channels, x * channels + 3), (row * width + x) * 3);
    previous = current;
  }
  return { width, height, pixels };
}

export function pngPixel(bytes: Uint8Array, x: number, y: number): number[] {
  const { width, height, pixels } = pngRgb(bytes);
  expect(x).toBeGreaterThanOrEqual(0); expect(x).toBeLessThan(width);
  expect(y).toBeGreaterThanOrEqual(0); expect(y).toBeLessThan(height);
  return Array.from(pixels.subarray((y * width + x) * 3, (y * width + x) * 3 + 3));
}

export function pngLuminanceRange(bytes: Uint8Array, rect: { x: number; y: number; width: number; height: number }): number {
  const { width, height, pixels } = pngRgb(bytes);
  let low = 255, high = 0;
  for (let y = Math.max(0, Math.ceil(rect.y)); y < Math.min(height, rect.y + rect.height); y++) {
    for (let x = Math.max(0, Math.ceil(rect.x)); x < Math.min(width, rect.x + rect.width); x++) {
      const offset = (y * width + x) * 3;
      const luminance = ((pixels[offset] ?? 0) + (pixels[offset + 1] ?? 0) + (pixels[offset + 2] ?? 0)) / 3;
      low = Math.min(low, luminance);
      high = Math.max(high, luminance);
    }
  }
  return high - low;
}

export function expectPngCrop(cropped: Uint8Array, whole: Uint8Array, rect: { x: number; y: number; width: number; height: number }): void {
  const crop = pngRgb(cropped), source = pngRgb(whole);
  expect({ width: crop.width, height: crop.height }).toEqual({ width: rect.width, height: rect.height });
  expect(rect.x).toBeGreaterThanOrEqual(0); expect(rect.y).toBeGreaterThanOrEqual(0);
  expect(rect.x + rect.width).toBeLessThanOrEqual(source.width);
  expect(rect.y + rect.height).toBeLessThanOrEqual(source.height);
  for (let row = 0; row < rect.height; row++) {
    const actual = crop.pixels.subarray(row * crop.width * 3, (row + 1) * crop.width * 3);
    const offset = ((rect.y + row) * source.width + rect.x) * 3;
    expect(Buffer.from(actual).equals(Buffer.from(source.pixels.subarray(offset, offset + rect.width * 3))), `Exact RGB pixels in logical crop row${row}`).toBe(true);
  }
}
