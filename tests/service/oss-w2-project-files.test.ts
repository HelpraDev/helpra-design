import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { zipSync } from 'fflate';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { OperationInput, OperationName } from '../../src/contracts/operations.js';
import { createService } from '../../src/service/index.js';

const human = { kind: 'human', trustedLocal: true } as const;
const agent = { kind: 'agent', trustedLocal: true } as const;
let directory: string;
let service: Awaited<ReturnType<typeof createService>>;

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'helpra-w2-project-files-'));
  service = await createService({ stateDir: path.join(directory, 'state'), controlPort: 0, previewPort: 0 });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await service?.close();
  await rm(directory, { recursive: true, force: true });
});

async function operation<N extends OperationName>(name: N, input: OperationInput<N>, actor: typeof human | typeof agent = agent) {
  const result = await service.operations.execute(name, input, actor);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.data;
}

async function createAndOpenCyrillicProject() {
  const project = await operation('design_create_project', { operationId: 'create-cyrillic', name: 'тест', template: 'empty' }, human);
  const projectsDir = path.join(service.workspace.workspaceRoot, 'projects');
  const folders = (await readdir(projectsDir)).filter(name => !name.startsWith('.'));
  expect(folders).toEqual([expect.stringMatching(/^project-[a-f0-9]{8}$/)]);
  const [slug] = folders;
  if (!slug) throw new Error('Managed project folder is missing');
  const opened = await operation('design_open_project', { rootPath: path.join(projectsDir, slug) }, human);
  expect(opened).toMatchObject({ workingCopyId: project.workingCopyId, manifest: { name: 'тест' } });
  expect(opened).not.toHaveProperty('gitCommit');
}

test('creates and reopens a project with a Cyrillic name in an ordinary non-Git folder', createAndOpenCyrillicProject);

test('creates and reopens a project with a Cyrillic name with Git absent from PATH', async () => {
  vi.stubEnv('PATH', '');
  await createAndOpenCyrillicProject();
});

test.skipIf(process.platform === 'win32').each([
  ['executable permission denied', 0o600],
  ['Git reports dubious ownership', 0o700],
])('creates and reopens a project with a Cyrillic name when %s', async (_, mode) => {
  const bin = path.join(directory, 'bin');
  await mkdir(bin);
  await writeFile(path.join(bin, 'git'), '#!/bin/sh\necho "fatal: detected dubious ownership" >&2\nexit 128\n', { mode });
  vi.stubEnv('PATH', bin);
  await createAndOpenCyrillicProject();
});

test('managed project creation, clone, archive, alternate-slug restore and owner-only physical purge', async () => {
  const create = { operationId: 'create-project', name: 'Workspace demo', slug: 'team-workspace', initialThemes: ['light', 'dark'] } as const;
  const project = await operation('design_create_project', { ...create, initialThemes: [...create.initialThemes], componentDirs: ['src/shared'] });
  const again = await operation('design_create_project', { ...create, initialThemes: [...create.initialThemes], componentDirs: ['src/shared'] });
  expect(again.workingCopyId).toBe(project.workingCopyId);
  expect(project).not.toHaveProperty('rootPath');
  expect(project.componentDirs).toEqual(['src/shared']);
  const topology = await operation('design_get_context', { workingCopyId: project.workingCopyId, detail: 'topology' });
  expect(topology.topology?.artboards.map(board => board.value.theme)).toEqual(['light', 'dark']);
  const clone = await operation('design_clone_project', { sourceWorkingCopyId: project.workingCopyId, slug: 'project-copy' });
  expect(clone.projectId).not.toBe(project.projectId);
  expect(clone.componentDirs).toEqual(project.componentDirs);
  const privateClone = await service.operations.execute('design_clone_project', { repository: 'https://127.0.0.1/repo', slug: 'private-clone' }, agent);
  expect(privateClone).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  const archived = await operation('design_archive_project', { workingCopyId: project.workingCopyId, expectedRevision: project.contentRevision });
  expect((await operation('design_list_projects', {})).projects.map(entry => entry.projectId)).toEqual([clone.projectId]);
  expect(Date.parse(archived.expiresAt) - Date.parse(archived.archivedAt)).toBe(30 * 24 * 60 * 60 * 1000);
  const restored = await operation('design_restore_archived_project', { trashId: archived.trashId, newSlug: 'restored-workspace' });
  expect(restored).toMatchObject({ projectId: project.projectId, workingCopyId: project.workingCopyId, contentRevision: project.contentRevision });
  const trash = await operation('design_archive_project', { workingCopyId: restored.workingCopyId, expectedRevision: restored.contentRevision });
  expect(await service.operations.execute('design_purge_project', { trashId: trash.trashId, confirmPurge: true }, agent)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  expect(await operation('design_purge_project', { trashId: trash.trashId, confirmPurge: true }, human)).toMatchObject({ purged: true, trashId: trash.trashId });
});

test('batch topology is atomic, expands thematic boards and lays them out in separate columns', async () => {
  const { workingCopyId, contentRevision: expectedRevision } = await operation('design_create_project', { operationId: 'create-layout-project', name: 'Layout', template: 'empty' });
  const invalid = await service.operations.execute('design_batch_topology', {
    workingCopyId, expectedRevision, operationId: 'invalid-batch',
    steps: [{ kind: 'create', entity: 'canvas' }, { kind: 'create', entity: 'page', parentId: 'unknown' }],
  }, agent);
  expect(invalid).toMatchObject({ ok: false, error: { code: 'missing_reference' } });
  expect((await service.workspace.revision(workingCopyId)).contentRevision).toBe(expectedRevision);
  const batch = await operation('design_batch_topology', {
    workingCopyId, expectedRevision, operationId: 'themed-batch', steps: [
      { kind: 'create', entity: 'canvas', value: { name: 'Browse' } },
      { kind: 'create', entity: 'page', parentId: '$prev[0].id', value: { name: 'Records' } },
      { kind: 'create', entity: 'artboard', parentId: '$prev.id', themes: ['dark', 'light'], value: { name: 'Records', emptySketch: true } },
    ],
  });
  expect(batch.beforeSnapshot).toBe(expectedRevision);
  expect(batch.steps.map(step => step.length)).toEqual([1, 1, 2]);
  const pageId = batch.steps[1]?.[0]?.id;
  if (!pageId) throw new Error('page missing');
  const layout = await operation('design_layout_page', { workingCopyId, expectedRevision: batch.contentRevision, pageId, mode: 'theme_columns' });
  expect(layout.positions).toEqual([
    { artboardId: batch.steps[2]?.[1]?.id, x: 0, y: 0 },
    { artboardId: batch.steps[2]?.[0]?.id, x: 1240, y: 0 },
  ]);
  const alt = batch.steps[2]?.[0]?.id;
  if (!alt) throw new Error('artboard missing');
  const reordered = await operation('design_batch_topology', { workingCopyId, expectedRevision: layout.contentRevision,
    operationId: 'board-reorder', steps: [{ kind: 'reorder', entity: 'artboard', id: alt, value: { order: 1 } }] });
  expect(reordered.contentRevision).not.toBe(layout.contentRevision);
});

test('assets validate MIME and revision, inventory dimensions and import without a host filename', async () => {
  const { workingCopyId, contentRevision } = await operation('design_create_project', { operationId: 'create-asset-project', name: 'Assets', template: 'demo' });
  const png = await sharp({ create: { width: 16, height: 13, channels: 3, background: '#222222' } }).png().toBuffer();
  const base64 = png.toString('base64');
  const target = { kind: 'project' as const, workingCopyId, assetPath: 'assets/fixture.png' };
  const uploaded = await operation('design_upload_asset', { target, operationId: 'upload-png', expectedRevision: contentRevision, base64, mimeType: 'image/png' });
  if (!('contentRevision' in uploaded) || !uploaded.contentRevision) throw new Error('asset revision missing');
  const listed = await operation('design_list_assets', { target: { kind: 'project', workingCopyId } });
  expect(listed.assets).toContainEqual(expect.objectContaining({ path: target.assetPath, width: 16, height: 13, mimeType: 'image/png' }));
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64');
  expect(await service.operations.execute('design_upload_asset', { target: { ...target, assetPath: 'assets/icon.svg' }, expectedRevision: uploaded.contentRevision, mimeType: 'image/svg+xml', base64: svg }, agent)).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  const deleted = await operation('design_delete_asset', { target, operationId: 'delete-asset', expectedRevision: uploaded.contentRevision });
  const staged = await operation('design_upload_asset', { target: { kind: 'import_staging' }, mimeType: 'application/zip',
    base64: Buffer.from(zipSync({ 'screen.html': Buffer.from('<!doctype html><html><body><main>Imported</main></body></html>') })).toString('base64') });
  if (!('archiveResourceId' in staged) || !staged.archiveResourceId) throw new Error('archive ID missing');
  const preview = await operation('design_import', { workingCopyId, expectedRevision: deleted.contentRevision, kind: 'claude-zip', mode: 'preview', archiveResourceId: staged.archiveResourceId });
  const applied = await operation('design_import', { workingCopyId, expectedRevision: deleted.contentRevision, kind: 'claude-zip', mode: 'apply', planId: preview.planId });
  expect(applied.applied).toBe(true);
  expect(applied.transferred.map(file => file.path)).toContainEqual(expect.stringMatching(/screen\.html$/));
  const entries = await service.workspace.listWorkingCopies();
  const root = entries.find(item => item.workingCopyId === workingCopyId)?.rootPath;
  if (!root) throw new Error('root missing');
  const inline = await operation('design_import', { workingCopyId, expectedRevision: (await service.workspace.revision(workingCopyId)).contentRevision, kind: 'html',
    mode: 'preview', inlineFiles: [{ path: 'inline.html', content: '<!doctype html><title>Inline</title><p>Sample</p>' }] });
  expect(inline.provenance.originalName).toBe('inline.html');
  await expect(readFile(path.join(root, target.assetPath))).rejects.toMatchObject({ code: 'ENOENT' });
});
