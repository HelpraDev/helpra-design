import { createService } from '../../src/service/index.js';
import { createExternalEditor } from '../../src/service/external/editor.js';
import { openExternalStore } from '../../src/service/external/store.js';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createDemoProject } from '../../src/project/index.js';
import { ensureDesignWorkspace } from '../../src/project/design-workspace.js';
import { launchLocalDaemon } from '../../src/service/local-cli.js';
import { ageTree, old } from '../render/preview-cache-fixture.js';

const profileWriteFailed = vi.hoisted(() => vi.fn<() => boolean>());
vi.mock('node:fs/promises', async importOriginal => {
 const fs = await importOriginal<typeof import('node:fs/promises')>();
 return { ...fs, async writeFile(...args: Parameters<typeof fs.writeFile>) {
  if (String(args[0]).includes('.preview-profile.') && profileWriteFailed()) {
   await fs.writeFile(args[0], 'partial');
   throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
  }
  return fs.writeFile(...args);
 } };
});

it('isolates legacy and standard daemons resolving to the same canonical runtime', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'helpra-cache-owners-'));
 let primary: Awaited<ReturnType<typeof launchLocalDaemon>>['owned'];
 let secondary: typeof primary;
 try {
  vi.stubEnv('HELPRA_DESIGN_PREVIEW_CACHE_KEEP_RECENT', '0');
  vi.stubEnv('HELPRA_DESIGN_PREVIEW_CACHE_MAX_BUILDS', '1');
  const normal = await ensureDesignWorkspace(undefined, { HELPRA_DESIGN_HOME: path.join(root, 'design') });
  const alias = await ensureDesignWorkspace(normal.runtime, {});
  expect(alias.runtime).toBe(normal.runtime);
  primary = (await launchLocalDaemon(normal, 0, 0, 'kubernetes')).owned;
  if (!primary) throw new Error('Expected fresh local daemon');
  const project = path.join(root, 'project');
  await createDemoProject(project);
  const { workingCopyId } = await primary.workspace.openProject({ rootPath: project });
  const rendered = await primary.operations.execute('design_render', { workingCopyId, artboardId: 'artboard-landing-desktop' }, { kind: 'human', trustedLocal: true });
  if (!rendered.ok || !rendered.data.previewUrl) throw new Error('Missing original preview');
  const build = path.join(normal.runtime, 'builds', rendered.data.renderId);
  await ageTree(build, old);
  secondary = (await launchLocalDaemon(alias, 0, 0, 'kubernetes')).owned;
  if (!secondary) throw new Error('Incompatible registry must have an isolated preview owner');
  expect(await readdir(normal.runtime)).toContainEqual(expect.stringMatching(/^\.preview-runtime-/));
  const otherProject = path.join(root, 'other-project');
  await createDemoProject(otherProject);
  const other = await secondary.workspace.openProject({ rootPath: otherProject });
  const result = await secondary.operations.execute('design_render', { workingCopyId: other.workingCopyId, artboardId: 'artboard-landing-desktop' }, { kind: 'human', trustedLocal: true });
  expect(result).toMatchObject({ ok: true, data: { status: 'ready' } });
  expect(await readdir(path.join(normal.runtime, 'builds'))).toEqual([rendered.data.renderId]);
  expect((await fetch(rendered.data.previewUrl)).status).toBe(200);
 } finally {
  await secondary?.close();
  await primary?.close();
  await rm(root, { force: true, recursive: true });
  vi.unstubAllEnvs();
 }
});

it('repairs a truncated profile under lock and preserves render and capture history after ENOSPC', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'helpra-preview-profile-'));
 const stateDir = path.join(root, 'state');
 const project = path.join(root, 'project');
 let service: Awaited<ReturnType<typeof createService>> | undefined;
 try {
  await createDemoProject(project);
  const start = () => createService({ stateDir, controlPort: 0, previewPort: 0 });
  service = await start();
  const { workingCopyId } = await service.workspace.openProject({ rootPath: project });
  const actor = { kind: 'human' as const, trustedLocal: true };
  const input = { workingCopyId, artboardId: 'artboard-landing-desktop' };
  const render = await service.operations.execute('design_render', input, actor);
  if (!render.ok || !render.data.previewUrl) throw new Error('Preview unavailable');
  const screenshot = { workingCopyId, renderId: render.data.renderId, rect: { x: 0, y: 0, width: 50, height: 50 } };
  const capture = await service.operations.execute('design_screenshot_region', screenshot, actor);
  if (!capture.ok) throw new Error('Capture unavailable');
  await expect(start()).rejects.toMatchObject({ code: 'service_unavailable' });
  expect(await readdir(stateDir)).not.toContainEqual(expect.stringMatching(/^\.preview-runtime-/));
  await service.close();
  const profile = path.join(stateDir, '.preview-profile');
  await writeFile(profile, '314a');
  profileWriteFailed.mockReturnValueOnce(true);
  await expect(start()).rejects.toMatchObject({ code: 'ENOSPC' });
  expect(await readFile(profile, 'utf8')).toBe('314a');
  service = await start();
  expect(await readFile(profile, 'utf8')).toMatch(/^[a-f0-9]{64}$/);
  expect(await readdir(stateDir)).not.toContainEqual(expect.stringMatching(/^\.preview-runtime-/));
  expect(await service.operations.execute('design_render', input, actor)).toMatchObject({ ok: true, data: { renderId: render.data.renderId } });
  expect((await fetch(service.previewOrigin + new URL(render.data.previewUrl).pathname)).status).toBe(200);
  const png = await fetch(new URL(capture.data.resource.url, service.controlOrigin), {
   headers: { Authorization: 'Bearer ' + service.token },
  });
  expect(png.status).toBe(200);
  expect(png.headers.get('Content-Type')).toBe('image/png');
 } finally { await service?.close(); await rm(root, { recursive: true, force: true }); }
});

it('releases the external profile lock if bridge recovery fails after renderer initialization', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'helpra-preview-failed-owner-'));
 const stateDir = path.join(root, 'state');
 const origins = { controlOrigin: 'https://control.example.test', previewOrigin: 'https://preview.example.test', derivedPreview: true };
 const store = await openExternalStore({ mode: 'external', stateDir, origins });
 let editor: Awaited<ReturnType<typeof createExternalEditor>> | undefined;
 try {
  const start = () => createExternalEditor({ stateDir, origins, store });
  const bridge = vi.spyOn(store, 'bridge').mockRejectedValueOnce(new Error('bridge recovery test failure'));
  await expect(start()).rejects.toThrow('bridge recovery test failure');
  bridge.mockRestore();
  editor = await start();
  expect(await readdir(path.join(stateDir, 'workspace'))).not.toContainEqual(expect.stringMatching(/^\.preview-runtime-/));
 } finally { await editor?.close(); await store.close(); await rm(root, { recursive: true, force: true }); }
});
