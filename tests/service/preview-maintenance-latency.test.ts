import { reviewRequests } from './maintenance-http-fixture.js';
import { link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createDemoProject } from '../../src/project/index.js';
import { previewCacheDefaults } from '../../src/render/preview-cache-config.js';
import { sweepPreviewCache } from '../../src/render/preview-cache-sweep.js';
import { createService } from '../../src/service/index.js';
import { cacheBuild, deferred } from '../render/preview-cache-fixture.js';

it('serves a saved comment, discussion list and health during a hard-linked cache sweep', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'preview-maintenance-'));
 const cache = path.join(root, 'cache');
 const project = path.join(root, 'project');
 let service: Awaited<ReturnType<typeof createService>> | undefined;
 let sweep: ReturnType<typeof sweepPreviewCache> | undefined;
 const abort = new AbortController();
 try {
  await mkdir(path.join(cache, 'builds'), { recursive: true, mode: 0o700 });
  const asset = path.join(root, 'shared-font');
  await writeFile(asset, 'font');
  for (let index = 0; index < 64; index++) {
   const { build } = await cacheBuild(cache, index);
   const assets = path.join(build, 'output', 'assets');
   await mkdir(assets);
   await link(asset, path.join(assets, 'font.woff2'));
  }
  await rm(asset);
  await createDemoProject(project);
  const running = service = await createService({ stateDir: path.join(root, 'state'), controlPort: 0, previewPort: 0 });
  const { workingCopyId, projectId } = await running.workspace.openProject({ rootPath: project });
  const probe = await reviewRequests(running, workingCopyId, projectId);
  await probe();
  const started = deferred<void>();
  let finished = false;
  sweep = sweepPreviewCache({ stateDir: cache, signal: abort.signal, config: { ...previewCacheDefaults, keepRecent: 0 },
   current: async () => undefined, isRegistered: () => false, protected: () => false,
   beginEviction: () => { started.resolve(); return () => {}; }, evicted() {},
  }).finally(() => { finished = true; });
  await Promise.race([started.promise, sweep.then(() => { throw new Error('Sweep finished before collection'); })]);
  expect(Math.max(...await probe())).toBeLessThan(200);
  expect(finished).toBe(false);
  expect(await sweep).toEqual({ removed: 64, bytesFreed: 320, errors: 0 });
 } finally {
  abort.abort();
  try { await sweep; } finally { await service?.close(); await rm(root, { recursive: true, force: true }); }
 }
});
