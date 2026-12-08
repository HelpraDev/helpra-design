import { lstat, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { pageSchema } from '../../src/contracts/project.js';
import { createDemoProject } from '../../src/project/index.js';
import { atomicProjectWrite } from '../../src/project/paths.js';
import { currentPreviewMarker } from '../../src/render/preview-build-paths.js';
import { createService } from '../../src/service/index.js';
import { ageTree, cacheBuild, old } from '../render/preview-cache-fixture.js';

it('protects the legacy default over a newer dark render and retires a marked build for a removed artboard', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'helpra-cache-topology-'));
 const stateDir = path.join(root, 'state'), projectRoot = path.join(root, 'project');
 const artboardId = 'artboard-landing-desktop', pagePath = 'canvases/landing/pages/main/page.json';
 const now = performance.now.bind(performance);
 let offset = 0;
 const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + offset);
 let service: Awaited<ReturnType<typeof createService>> | undefined;
 try {
  vi.stubEnv('HELPRA_DESIGN_PREVIEW_CACHE_KEEP_RECENT', '0');
  vi.stubEnv('HELPRA_DESIGN_PREVIEW_CACHE_MAX_BUILDS', '1');
  await createDemoProject(projectRoot);
  service = await createService({ stateDir, controlPort: 0, previewPort: 0 });
  const { workingCopyId } = await service.workspace.openProject({ rootPath: projectRoot });
  const render = async (theme?: 'dark') => {
   const result = await service?.operations.execute('design_render', { workingCopyId, artboardId, theme }, { kind: 'human', trustedLocal: true });
   if (!result?.ok || result.data.status !== 'ready') throw new Error('Missing preview fixture');
   return result.data;
  };
  const light = await render();
  const dark = await render('dark');
  expect(light.contentRevision).toBe(dark.contentRevision);
  expect(Date.parse(dark.createdAt)).toBeGreaterThan(Date.parse(light.createdAt));
  const build = (id: string) => path.join(stateDir, 'builds', id);
  const manifest = (id: string) => path.join(stateDir, 'renders', id + '.output.json');
  await service.close();
  await unlink(path.join(build(light.renderId), currentPreviewMarker));
  for (const { renderId } of [light, dark]) {
   const saved = JSON.parse(await readFile(manifest(renderId), 'utf8'));
   delete saved.renderId;
   delete saved.dependencyDigest;
   await writeFile(manifest(renderId), JSON.stringify(saved));
   await ageTree(build(renderId), old);
  }
  service = await createService({ stateDir, controlPort: 0, previewPort: 0 });
  offset += 20 * 60_000;
  await vi.waitFor(() => expect(lstat(build(dark.renderId))).rejects.toMatchObject({ code: 'ENOENT' }), { timeout: 5000 });
  await expect(lstat(build(light.renderId))).resolves.toBeDefined();
  await expect(render()).resolves.toMatchObject({ renderId: light.renderId });
  await service.close();
  await ageTree(build(light.renderId), old);
  const page = pageSchema.parse(JSON.parse(await readFile(path.join(projectRoot, pagePath), 'utf8')));
  const orphan = await cacheBuild(stateDir, 99);
  await atomicProjectWrite(projectRoot, pagePath, '{corrupt');
  service = await createService({ stateDir, controlPort: 0, previewPort: 0 });
  offset += 20 * 60_000;
  await vi.waitFor(() => expect(lstat(orphan.build)).rejects.toMatchObject({ code: 'ENOENT' }), { timeout: 5000 });
  await expect(lstat(build(light.renderId))).resolves.toBeDefined();
  await service.close();
  await atomicProjectWrite(projectRoot, pagePath, JSON.stringify({
   ...page, artboardPaths: page.artboardPaths.filter(item => !item.includes('/desktop/')),
  }));
  service = await createService({ stateDir, controlPort: 0, previewPort: 0 });
  offset += 20 * 60_000;
  await vi.waitFor(() => expect(lstat(build(light.renderId))).rejects.toMatchObject({ code: 'ENOENT' }), { timeout: 5000 });
 } finally {
  await service?.close();
  await rm(root, { force: true, recursive: true });
  clock.mockRestore();
  vi.unstubAllEnvs();
 }
});
