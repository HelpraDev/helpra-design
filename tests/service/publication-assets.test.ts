import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { serverFixture } from './server-harness.js';
import { validatePublication } from '../../src/publication/validate.js';

describe('publication runtime dependency validation', () => {
 let fixture: Awaited<ReturnType<typeof serverFixture>>;
 let entrypoint: string, original: Buffer;
 beforeAll(async () => {
  fixture = await serverFixture();
  entrypoint = path.join(fixture.roots.works, 'src/landing.html');
  original = await readFile(entrypoint);
 });
 afterAll(async () => { if (fixture) await rm(fixture.directory, { recursive: true, force: true }); });

 test.each([
  { source: '<meta property="og:image" content="https://example.invalid/image.svg">', code: 'publication_invalid' },
  { source: '<meta property="og:image" content="//example.invalid/image.svg">', code: 'publication_invalid' },
  { source: '<meta property="og:image" content="blob:fixture">', code: 'publication_invalid' },
  { source: '<object data="./missing.svg"></object>', code: 'missing_reference' },
  { source: '<meta property="og:image" content="../../../outside.svg">', code: 'path_outside_root' },
  { source: '<base>', code: 'unsupported_asset_reference' },
 ])('rejects $code from runtime-only inputs: $source', async ({ source, code }) => {
  await writeFile(entrypoint, `<!doctype html>${source}`);
  try { await expect(validatePublication(fixture.roots.works, fixture.works.projectId)).rejects.toMatchObject({ code }); }
  finally { await writeFile(entrypoint, original); }
 });

 test('rejects remote inputs before resolving an earlier missing local dependency', async () => {
  await writeFile(entrypoint, '<!doctype html><object data="./missing.svg"></object><meta property="og:image" content="https://example.invalid/image.svg">');
  try { await expect(validatePublication(fixture.roots.works, fixture.works.projectId)).rejects.toMatchObject({ code: 'publication_invalid' }); }
  finally { await writeFile(entrypoint, original); }
 });

 test('validates references omitted by conservative source discovery and returns a stable full receipt', async () => {
  const asset = path.join(fixture.roots.works, 'src/fixture-image.svg');
  await writeFile(asset, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  await writeFile(entrypoint, '<!doctype html><meta property="og:image" content="./fixture-image.svg"><object data="./fixture-image.svg"></object>');
  try {
   const first = await validatePublication(fixture.roots.works, fixture.works.projectId);
   expect(first.graph.metadata).toBe('complete');
   expect(first.projectId).toBe(fixture.works.projectId);
   expect(first.history.snapshots).toBe(0);
   expect(await validatePublication(fixture.roots.works, fixture.works.projectId)).toEqual(first);
  } finally { await writeFile(entrypoint, original); await rm(asset); }
 });
});
