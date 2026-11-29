import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildFixture } from './build-fixture.js';
import { build } from 'vite';
import { buildPreview } from '../../src/render/build.js';

vi.mock('vite', () => ({ build: vi.fn() }));
let stateDir: string;
beforeEach(async () => { stateDir = await mkdtemp(path.join(tmpdir(), 'helpra-build-cleanup-')); vi.mocked(build).mockReset(); });
afterEach(async () => { await rm(stateDir, { recursive: true, force: true }); });
async function emitOutput(outDir: string) {
 await mkdir(outDir, { recursive: true });
 await writeFile(path.join(outDir, 'index.html'), 'Completed immutable preview');
}

test('failed build removes its unpublished partial output and preserves other active/evidence paths', async () => {
 const request = buildFixture(stateDir, { 'index.html': '<script type="module">document.title = "Vite fixture";</script>' });
 const protectedFiles = [
  'builds/render-existing/output/index.html', 'resources/capture-existing.bin',
  'project/.system/review/attachments/frozen.png', 'project/.system/history/saved/manifest.json',
 ];
 for (const file of protectedFiles) {
  await mkdir(path.dirname(path.join(stateDir, file)), { recursive: true });
  await writeFile(path.join(stateDir, file), `protected:${file}`);
 }
 const diskFailure = Object.assign(new Error('Injected output write failure'), { code: 'ENOSPC' });
 vi.mocked(build).mockImplementation(async config => {
  const outDir = config?.build?.outDir;
  if (!outDir) throw new Error('Missing output directory');
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, 'partial.bin'), Buffer.alloc(16384));
  throw diskFailure;
 });
 await expect(buildPreview(request)).rejects.toBe(diskFailure);
 await expect(access(path.join(stateDir, 'builds', request.record.renderId))).rejects.toMatchObject({ code: 'ENOENT' });
 for (const file of protectedFiles) expect(await readFile(path.join(stateDir, file), 'utf8')).toBe(`protected:${file}`);
});

test('an existing build identity is never overwritten or cleaned as a new job', async () => {
 const request = buildFixture(stateDir, { 'index.html': '<script type="module">document.title = "Vite fixture";</script>' });
 const output = path.join(stateDir, 'builds', request.record.renderId, 'output');
 await emitOutput(output);
 vi.mocked(build).mockImplementation(async () => { await writeFile(path.join(output, 'index.html'), 'overwritten'); return []; });
 await expect(buildPreview(request)).rejects.toBeDefined();
 expect(build).not.toHaveBeenCalled();
 expect(await readFile(path.join(output, 'index.html'), 'utf8')).toBe('Completed immutable preview');
});

test('successful output survives while only temporary input is removed', async () => {
 const request = buildFixture(stateDir, { 'index.html': '<script type="module">document.title = "Vite fixture";</script>' });
 vi.mocked(build).mockImplementation(async config => {
  const outDir = config?.build?.outDir;
  if (!outDir) throw new Error('Missing output directory');
  await emitOutput(outDir);
  return [];
 });
 const output = await buildPreview(request);
 expect(output.files).toContain('index.html');
 expect(await readFile(path.join(output.root, output.entryFile), 'utf8')).toBe('Completed immutable preview');
 await expect(access(path.join(stateDir, 'builds', request.record.renderId, 'input'))).rejects.toMatchObject({ code: 'ENOENT' });
});
