import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { zipSync } from 'fflate';
import { createWorkspaceService, type ProjectWorkspace } from '../../src/project/workspace.js';
import { createImporter } from '../../src/project/imports.js';
import { cloneRepository, inspectGit } from '../../src/project/git.js';
import { getTopology } from '../../src/project/format.js';
import { hashBytes } from '../../src/project/paths.js';
import { prepareRenderInputs, readRenderSelection } from '../../src/render/inputs.js';

const execute = promisify(execFile);
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture(mode: 'legacy' | 'component' = 'legacy'): Promise<{ base: string; workspace: ProjectWorkspace; root: string; workingCopyId: string; expectedRevision: string }> {
  const base = await mkdtemp(path.join(tmpdir(), 'design-import-'));
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const workspace = await createWorkspaceService({ stateDir: path.join(base, 'state'), watch: false });
  cleanups.push(() => workspace.close());
  const root = path.join(base, 'project');
  if (mode === 'legacy') {
    await Promise.all(['components', 'src'].map(directory => mkdir(path.join(root, directory), { recursive: true })));
    await writeFile(path.join(root, 'design.manifest.json'), JSON.stringify({
      schemaVersion: 1, projectId: 'legacy-import-fixture', name: 'Legacy imports', designSystem: 'design-system/system.json',
      components: 'components', canvases: [], sourceRoots: ['src', 'fixtures'], assetRoots: ['assets'],
    }));
    await writeFile(path.join(root, 'design.lock.json'), JSON.stringify({
      schemaVersion: 1, renderer: { name: 'helpra-web', version: '0.1.0' },
      tokenProfile: 'dtcg-2025.10-core-v1', dependencies: {},
    }));
  }
  const context = await workspace.openProject({ rootPath: root, create: mode === 'component' });
  return { base, workspace, root, workingCopyId: context.workingCopyId, expectedRevision: context.contentRevision };
}

it('previews authored blocks and reference-only entries before importing a ZIP into the public pool', async () => {
  const f = await fixture('component');
  const markup = '<main><h1>Команда &amp; доступ</h1><p>Лимит &lt; 5.</p><ul><li>Владелец</li></ul>'
    + '<label>Имя<input type="text"></label><button type="button">Сохранить</button>'
    + '<h2 hidden>Скрытый заголовок</h2><img src="banner.svg"><script src="unused.js"></script></main>';
  const asset = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  const archive = zipSync({
    'index.html': Buffer.from(markup), 'banner.svg': asset,
    'unused.js': Buffer.from('import "./module-not-in-archive.js";'),
    'picture.html': Buffer.from('<img src="banner.svg">'),
    'design-system/rules/colors.md': Buffer.from('Incoming colors'),
  });
  const sourcePath = path.join(f.base, 'reference.zip');
  await writeFile(sourcePath, archive);
  const input = { workingCopyId: f.workingCopyId, expectedRevision: f.expectedRevision, sourcePath, kind: 'claude-zip' as const };
  const preview = await f.workspace.importProject({ ...input, mode: 'preview' });
  expect(preview).toMatchObject({ outcome: 'authored-screens', screenResults: [
    { source: 'index.html', status: 'authored', components: 6 },
    { source: 'picture.html', status: 'reference-only' },
  ] });
  expect(preview.systemConflicts).toEqual([]);
  expect(preview.losses).toContainEqual(expect.objectContaining({ code: 'import_unsupported_elements', path: 'index.html', message: expect.stringContaining('img') }));
  expect(await f.workspace.revision(f.workingCopyId)).toMatchObject({ contentRevision: f.expectedRevision });
  const apply = { ...input, mode: 'apply' as const, planId: preview.planId };
  await expect(f.workspace.importProject({ ...apply, decisions: { 'design-system/rules/colors.md': 'replace' } })).rejects.toMatchObject({ code: 'import_conflict' });
  const applied = await f.workspace.importProject(apply);
  expect(applied).toEqual({ ...preview, applied: true });
  expect(await f.workspace.importProject(apply)).toEqual(applied);
  const [board] = (await getTopology(f.workspace, f.workingCopyId)).artboards;
  const entrypoint = board!.value.entrypoint.path;
  expect(entrypoint).toMatch(/^src\/screens\/.+\.html$/);
  const html = await readFile(path.join(f.root, entrypoint), 'utf8');
  expect(html).toContain('>Команда &amp; доступ</h1>');
  expect(html).toContain('>Лимит &lt; 5.</p>');
  expect(html).toContain('hd-screen-list-row');
  expect(html).toContain('<input type="text">');
  expect(html).toContain('hd-screen-button--secondary');
  expect(html).not.toMatch(/banner\.svg|unused\.js|Скрытый заголовок/);
  const recipe = await readFile(path.join(f.root, `${entrypoint}.screen.json`), 'utf8');
  expect(recipe).toContain('"use": "helpra.heading"');
  expect(await readFile(path.join(f.root, `imports/${preview.id}/original.zip`))).toEqual(Buffer.from(archive));
  const reference = applied.transferred.find(item => item.kind === 'reference-file' && item.path.endsWith('/banner.svg.bin'));
  expect(await readFile(path.join(f.root, reference!.path))).toEqual(asset);
  expect(await readFile(path.join(f.root, 'design-system/rules/colors.md'), 'utf8')).not.toBe('Incoming colors');
  const reader = await f.workspace.openSnapshot(f.workingCopyId, undefined, { readOnly: true });
  const selection = await readRenderSelection(reader, board!.value.id);
  expect(reader.members.has(reference!.path)).toBe(true);
  const render = await prepareRenderInputs(reader, selection, 'light');
  expect([...render.inputs.keys()]).toEqual([entrypoint, 'src/screens/helpra-screen-fonts.css']);
});

it('keeps a standalone HTML reference with explicit status when it has no authorable blocks', async () => {
  const f = await fixture('component');
  const sourcePath = path.join(f.base, 'picture.html');
  const source = Buffer.from('<img src="unavailable.png">');
  await writeFile(sourcePath, source);
  const input = { workingCopyId: f.workingCopyId, expectedRevision: f.expectedRevision, sourcePath, kind: 'html' as const };
  const preview = await f.workspace.importProject({ ...input, mode: 'preview' });
  expect(preview).toMatchObject({
    outcome: 'reference-only', screenResults: [{ source: 'picture.html', status: 'reference-only' }],
    losses: expect.arrayContaining([expect.objectContaining({ code: 'import_reference_only', path: 'picture.html' })]),
  });
  const applied = await f.workspace.importProject({ ...input, mode: 'apply', planId: preview.planId });
  expect(applied).toEqual({ ...preview, applied: true });
  expect((await getTopology(f.workspace, f.workingCopyId)).artboards).toEqual([]);
  expect(await readFile(path.join(f.root, `imports/${preview.id}/original.html.bin`))).toEqual(source);
});

it('previews oversized or non-UTF-8 HTML as a reference with the actual reason', async () => {
  const f = await fixture('component');
  const sourcePath = path.join(f.base, 'boundary.html');
  const input = { workingCopyId: f.workingCopyId, expectedRevision: f.expectedRevision, sourcePath, kind: 'html' as const, mode: 'preview' as const };
  for (const [bytes, reason] of [[Buffer.alloc(512 * 1024 + 1, 0x41), 'предел автоматической компоновки'], [Buffer.from([0xff]), 'UTF-8']] as const) {
    await writeFile(sourcePath, bytes);
    const preview = await f.workspace.importProject(input);
    expect(preview).toMatchObject({ outcome: 'reference-only', losses: expect.arrayContaining([
      expect.objectContaining({ code: 'import_reference_only', message: expect.stringContaining(reason) }),
    ]) });
  }
});

it('previews without writes, then preserves original ZIP, binary assets and unknown provider files', async () => {
  const f = await fixture();
  const source = zipSync({ 'index.html': Buffer.from('<img src="asset.bin"><h1 data-design-id="existing-id">Hello</h1>\r\n'), 'asset.bin': Uint8Array.from([0, 255, 128, 10]), 'provider.custom': Buffer.from('unrecognized') });
  const sourcePath = path.join(f.base, 'export.zip'); await writeFile(sourcePath, source);
  const importer = createImporter(f.workspace);
  const input = { workingCopyId: f.workingCopyId, expectedRevision: f.expectedRevision, sourcePath, kind: 'claude-zip' as const };
  const preview = await importer.importProject({ ...input, mode: 'preview' });
  expect(preview.applied).toBe(false);
  expect(preview.planId).toBe(preview.id);
  expect(preview.unknownFiles).toEqual(['asset.bin', 'provider.custom']);
  expect((await f.workspace.revision(f.workingCopyId)).contentRevision).toBe(f.expectedRevision);
  expect(preview.losses.some((loss) => loss.code === 'provider_metadata_unavailable')).toBe(true);
  const applied = await createImporter(f.workspace).importProject({ ...input, mode: 'apply', planId: preview.planId });
  expect(applied.applied).toBe(true);
  expect(await readFile(path.join(f.root, `imports/${preview.id}/original.zip`))).toEqual(Buffer.from(source));
  expect(await readFile(path.join(f.root, `imports/${preview.id}/files/asset.bin`))).toEqual(Buffer.from([0, 255, 128, 10]));
  const topology = await getTopology(f.workspace, f.workingCopyId);
  expect(topology.artboards).toHaveLength(1);
  expect(topology.artboards[0]?.value.entrypoint.path).toBe(`imports/${preview.id}/files/index.html`);
  expect((await f.workspace.getProject(f.workingCopyId)).manifest.designSystem).toBe('design-system/system.json');
  expect(await importer.importProject({ ...input, mode: 'apply', planId: preview.id })).toEqual(applied);
});

it('requires a cached plan and rejects changed source bytes, stale revision and changed selection', async () => {
  const f = await fixture(); const sourcePath = path.join(f.base, 'index.html'); await writeFile(sourcePath, '<h1>One</h1>');
  const importer = createImporter(f.workspace);
  const input = { workingCopyId: f.workingCopyId, expectedRevision: f.expectedRevision, sourcePath, kind: 'html' as const };
  await expect(importer.importProject({ ...input, mode: 'apply' })).rejects.toMatchObject({ code: 'invalid_input' });
  const preview = await importer.importProject({ ...input, mode: 'preview' });
  await expect(importer.importProject({ ...input, mode: 'apply', planId: preview.id, selectedEntrypoints: [] })).rejects.toMatchObject({ code: 'import_conflict' });
  await writeFile(sourcePath, '<h1>Two</h1>');
  await expect(importer.importProject({ ...input, mode: 'apply', planId: preview.id })).rejects.toMatchObject({ code: 'import_conflict' });
  await writeFile(sourcePath, '<h1>One</h1>'); await writeFile(path.join(f.root, 'src/changed.txt'), 'new');
  await expect(importer.importProject({ ...input, mode: 'apply', planId: preview.id })).rejects.toMatchObject({ code: 'import_conflict' });
});

it.each(['../escape.html', '%252e%252e/escape.html', '.env', 'assets/private.key'])('blocks ZIP traversal and private paths: %s', async (filename) => {
  const f = await fixture(); const sourcePath = path.join(f.base, 'unsafe.zip'); await writeFile(sourcePath, zipSync({ [filename]: Buffer.from('blocked') }));
  await expect(createImporter(f.workspace).importProject({ workingCopyId: f.workingCopyId, expectedRevision: f.expectedRevision, sourcePath, kind: 'claude-zip', mode: 'preview' })).rejects.toMatchObject({ code: expect.stringMatching(/path_outside_root|forbidden_path/) });
  expect((await f.workspace.revision(f.workingCopyId)).contentRevision).toBe(f.expectedRevision);
});

it('blocks ZIP symlinks and compression bombs before expansion, and selected source symlinks', async () => {
  const f = await fixture(); const sourcePath = path.join(f.base, 'unsafe.zip');
  const input = { workingCopyId: f.workingCopyId, expectedRevision: f.expectedRevision, sourcePath, kind: 'claude-zip' as const, mode: 'preview' as const };
  const symlinkZip = Buffer.from(zipSync({ 'link.html': Buffer.from('target') }));
  const central = symlinkZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); symlinkZip.writeUInt32LE(0xa1ff0000, central + 38); await writeFile(sourcePath, symlinkZip);
  await expect(createImporter(f.workspace).importProject(input)).rejects.toMatchObject({ code: 'symlink_escape' });
  await writeFile(sourcePath, zipSync({ 'bomb.html': new Uint8Array(1024 * 1024) }));
  await expect(createImporter(f.workspace).importProject(input)).rejects.toMatchObject({ code: 'invalid_input' });
  const link = path.join(f.base, 'link.zip'); await symlink(sourcePath, link);
  await expect(createImporter(f.workspace).importProject({ ...input, sourcePath: link })).rejects.toMatchObject({ code: 'forbidden_path' });
});

it('rejects method-0 ZIP entries whose declared output size hides copied bytes', async () => {
  const f = await fixture();
  const bytes = Buffer.from(zipSync({ 'index.html': new Uint8Array(1024 * 1024) }, { level: 0 }));
  const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  bytes.writeUInt32LE(1, central + 24);
  const sourcePath = path.join(f.base, 'misreported.zip'); await writeFile(sourcePath, bytes);
  await expect(createImporter(f.workspace).importProject({ workingCopyId: f.workingCopyId, expectedRevision: f.expectedRevision, sourcePath, kind: 'claude-zip', mode: 'preview' })).rejects.toMatchObject({ code: 'invalid_input' });
});

it('rejects overlapping ZIP payloads and ZIP64 metadata before decoding', async () => {
  const f = await fixture(); const sourcePath = path.join(f.base, 'invalid.zip');
  const input = { workingCopyId: f.workingCopyId, expectedRevision: f.expectedRevision, sourcePath, kind: 'claude-zip' as const, mode: 'preview' as const };
  const bytes = Buffer.from(zipSync({ 'one.html': Buffer.from('one'), 'two.html': Buffer.from('two') }, { level: 0 }));
  const signature = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  const first = bytes.indexOf(signature); const second = bytes.indexOf(signature, first + 4);
  bytes.writeUInt32LE(bytes.readUInt32LE(first + 42), second + 42); await writeFile(sourcePath, bytes);
  await expect(createImporter(f.workspace).importProject(input)).rejects.toMatchObject({ code: 'invalid_input' });
  const single = Buffer.from(zipSync({ 'index.html': Buffer.from('hi') }, { level: 0 }));
  const central = single.indexOf(signature); const extra = central + 46 + single.readUInt16LE(central + 28);
  const zip64 = Buffer.concat([single.subarray(0, extra), Buffer.from([1, 0, 0, 0]), single.subarray(extra)]);
  zip64.writeUInt16LE(4, central + 30); const end = zip64.length - 22; zip64.writeUInt32LE(zip64.readUInt32LE(end + 12) + 4, end + 12);
  await writeFile(sourcePath, zip64);
  await expect(createImporter(f.workspace).importProject(input)).rejects.toMatchObject({ code: 'invalid_input' });
});

it('bounds actual deflate output and verifies decoded entry CRC', async () => {
  const f = await fixture(); const sourcePath = path.join(f.base, 'invalid.zip');
  const input = { workingCopyId: f.workingCopyId, expectedRevision: f.expectedRevision, sourcePath, kind: 'claude-zip' as const, mode: 'preview' as const };
  const compressed = Buffer.from(zipSync({ 'index.html': Buffer.from('A'.repeat(1024 * 1024)) }));
  const central = compressed.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); compressed.writeUInt32LE(1, central + 24); compressed.writeUInt32LE(1, 22); await writeFile(sourcePath, compressed);
  await expect(createImporter(f.workspace).importProject(input)).rejects.toMatchObject({ code: 'invalid_input' });
  const corrupt = Buffer.from(zipSync({ 'index.html': Buffer.from('original') }, { level: 0 }));
  const data = 30 + corrupt.readUInt16LE(26) + corrupt.readUInt16LE(28); corrupt[data] = 0;
  await writeFile(sourcePath, corrupt);
  await expect(createImporter(f.workspace).importProject(input)).rejects.toMatchObject({ code: 'invalid_input' });
});

it.each(['keep', 'rename', 'replace'] as const)('requires an explicit %s system decision and merges only into the existing root', async (decision) => {
  const f = await fixture(); const systemPath = 'design-system/rules/colors.md';
  await mkdir(path.join(f.root, 'design-system/rules'), { recursive: true }); await writeFile(path.join(f.root, systemPath), 'old colors');
  const expectedRevision = (await f.workspace.revision(f.workingCopyId)).contentRevision;
  const sourcePath = path.join(f.base, 'export.zip'); await writeFile(sourcePath, zipSync({ 'index.html': Buffer.from('<h1>Imported</h1>'), [systemPath]: Buffer.from('new colors') }));
  const importer = createImporter(f.workspace); const input = { workingCopyId: f.workingCopyId, expectedRevision, sourcePath, kind: 'claude-zip' as const };
  const preview = await importer.importProject({ ...input, mode: 'preview' });
  expect(preview.systemConflicts[0]?.message).toContain(hashBytes('old colors'));
  await expect(importer.importProject({ ...input, mode: 'apply', planId: preview.id })).rejects.toMatchObject({ code: 'import_conflict' });
  await importer.importProject({ ...input, mode: 'apply', planId: preview.id, decisions: { [systemPath]: decision } });
  expect(await readFile(path.join(f.root, systemPath), 'utf8')).toBe(decision === 'replace' ? 'new colors' : 'old colors');
  expect(await readFile(path.join(f.root, `imports/${preview.id}/files/${systemPath}`), 'utf8')).toBe('new colors');
  await expect(importer.importProject({ ...input, mode: 'apply', planId: preview.id, decisions: { [systemPath]: decision === 'keep' ? 'replace' : 'keep' } })).rejects.toMatchObject({ code: 'import_conflict' });
});

describe('read-only Git inspection and explicit cloning', () => {
  it('inspects a nested design folder and clones without executing repository scripts', async () => {
    const f = await fixture(); expect(await inspectGit(f.root)).toEqual({});
    const repository = path.join(f.base, 'repository'); await mkdir(repository); await mkdir(path.join(repository, 'design'));
    await writeFile(path.join(repository, 'design/file.txt'), 'source');
    await execute('git', ['init', repository]); await execute('git', ['-C', repository, 'add', '.']);
    await execute('git', ['-C', repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture']);
    const info = await inspectGit(path.join(repository, 'design')); expect(info).toMatchObject({ gitRoot: repository, designSubdir: 'design', gitCommit: expect.stringMatching(/^[a-f0-9]{40}$/) });
    const destination = path.join(f.base, 'cloned'); expect(await cloneRepository({ repository, destination, designSubdir: 'design' })).toBe(path.join(destination, 'design'));
    expect(await readFile(path.join(destination, 'design/file.txt'), 'utf8')).toBe('source');
    await expect(cloneRepository({ repository: 'ext::sh payload', destination: path.join(f.base, 'bad') })).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(cloneRepository({ repository, destination: path.join(f.base, 'bad'), branch: '--upload-pack=bad' })).rejects.toMatchObject({ code: 'invalid_input' });
  });
});
