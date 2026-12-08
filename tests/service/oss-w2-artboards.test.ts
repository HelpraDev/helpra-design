import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { referenceExcerpt } from '../../src/brief/reference-excerpt.js';
import { referenceScreens } from '../../src/brief/references.js';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { OperationInput, OperationName } from '../../src/contracts/operations.js';
import { artboardSchema, canvasSchema, pageSchema } from '../../src/contracts/project.js';
import { projectBriefOutputSchema } from '../../src/contracts/project-brief.js';
import type { SnapshotReader } from '../../src/contracts/project-read.types.js';
import { createDemoProject } from '../../src/project/demo.js';
import { parseFile } from '../../src/project/format.js';
import { hashBytes } from '../../src/project/paths.js';
import { SearchBudget } from '../../src/search/budget.js';
import { createService } from '../../src/service/index.js';
import { mcpTextBytes } from '../../src/service/mcp-content.js';
import { createMcpServer } from '../../src/service/mcp.js';

const human = { kind: 'human', trustedLocal: true } as const;
const agent = { kind: 'agent', trustedLocal: true } as const;
let directory: string;
let root: string;
let service: Awaited<ReturnType<typeof createService>>;
let workingCopyId: string;
let revision: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'helpra-w2-artboards-'));
  root = path.join(directory, 'project');
  await createDemoProject(root);
  service = await createService({ stateDir: path.join(directory, 'state'), controlPort: 0, previewPort: 0 });
  const project = await service.workspace.openProject({ rootPath: root });
  workingCopyId = project.workingCopyId;
  revision = project.contentRevision;
});
afterEach(async () => {
  await service?.close();
  await rm(directory, { recursive: true, force: true });
});

async function operation<N extends OperationName>(name: N, input: OperationInput<N>, actor: typeof agent | typeof human = agent) {
  const result = await service.operations.execute(name, input, actor);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.data;
}

async function http(route: string, method: string, payload?: object) {
  const response = await fetch(`${service.controlOrigin}/api/working-copies/${workingCopyId}/${route}`, {
    method, headers: { Authorization: `Bearer ${service.token}`, 'Content-Type': 'application/json' },
    ...(payload && { body: JSON.stringify(payload) }),
  });
  const result: unknown = await response.json();
  expect(response.status, JSON.stringify(result)).toBe(200);
  return result;
}

test('HTTP creates a clean sketch, patches appearance and forks a cross-page HTML copy', async () => {
  await http('artboards', 'POST', { expectedRevision: revision, operationId: 'create-sketch', pageId: 'page-landing',
    mode: 'empty_sketch', preset: 'mobile', placement: { mode: 'exact', x: 50, y: -950 } });
  const opened = await operation('design_get_context', { workingCopyId, detail: 'topology' });
  const sketch = opened.topology?.artboards.find(({ value }) => value.name === 'Новый макет');
  expect(sketch?.value).toMatchObject({ viewport: { width: 390, height: 844 }, position: { x: 50, y: -950 } });
  if (!sketch) throw new Error('sketch missing');
  const artboardId = sketch.value.id;
  expect(await readFile(path.join(root, sketch.value.entrypoint.path), 'utf8')).toContain('data-empty-artboard="true"');
  await http(`artboards/${artboardId}/appearance`, 'PATCH', {
    expectedRevision: opened.contentRevision, name: 'Reference', width: 510, height: 930, x: 12, y: -800, theme: 'dark',
    background: { kind: 'solid', value: '#182838' }, reference: { enabled: true, note: 'Use this shell' },
  });
  const next = await service.workspace.revision(workingCopyId);
  const updated = await parseFile(root, sketch.path, artboardSchema);
  expect(updated).toMatchObject({ name: 'Reference', theme: 'dark', viewport: { width: 510, height: 930 },
    position: { x: 12, y: -800 }, background: { kind: 'solid', color: '#182838' }, reference: { enabled: true } });
  const approval = await service.operations.execute('design_set_artboard_approval', {
    workingCopyId, artboardId, expectedRevision: next.contentRevision, status: 'approved',
  }, human);
  if (!approval.ok) throw new Error(JSON.stringify(approval.error));
  await http(`artboards/${artboardId}/duplicate`, 'POST', {
    operationId: 'cross-page-copy', expectedRevision: approval.data.contentRevision, targetCanvasId: 'canvas-admin',
    targetPageId: 'page-admin', placement: { mode: 'exact', x: 0, y: 0 }, cloneContent: 'empty_shell',
  });
  const topology = await operation('design_get_context', { workingCopyId, detail: 'topology' });
  const copy = topology.topology?.artboards.find(({ value }) => value.name === 'Reference copy')?.value;
  expect(copy).toMatchObject({ pageId: 'page-admin', theme: 'dark', entrypoint: { kind: 'html' } });
  if (!copy) throw new Error('copy missing');
  expect(copy.entrypoint.path).toBe(`src/screens/${copy.id}.html`);
  expect(copy.position).not.toEqual({ x: 0, y: 0 });
  expect(copy.approval).toMatchObject({ status: 'in_progress' });
  expect(copy.reference).toBeUndefined();
  expect(await readFile(path.join(root, copy.entrypoint.path), 'utf8')).toContain('data-empty-artboard="true"');
  const conflict = await service.operations.execute('design_set_artboard_appearance', { workingCopyId, artboardId, expectedRevision: revision, width: 600 }, agent);
  expect(conflict).toMatchObject({ ok: false, error: { code: 'source_conflict' } });
});

test.each([human, agent])('artboard creation as $kind defaults to 17px and persists explicit 0px', async actor => {
  const cases = [{ appearance: {}, expected: 17 }, { appearance: { borderRadius: 0 }, expected: 0 }] as const;
  for (const { appearance, expected } of cases) {
    const created = await operation('design_create_artboard', {
      workingCopyId, expectedRevision: revision, operationId: `create-radius-${expected}`, pageId: 'page-landing',
      ...appearance,
    }, actor);
    revision = created.contentRevision;
    const { topology } = await operation('design_get_context', { workingCopyId, detail: 'topology' });
    const entry = topology?.artboards.find(({ value }) => value.id === created.artboardId);
    if (!entry) throw new Error('Created artboard is missing from topology');
    expect((await parseFile(root, entry.path, artboardSchema)).borderRadius).toBe(expected);
  }
});

test('MCP full HTML clone forks the document and exposes preferred references and component directories', async () => {
  await mkdir(path.join(root, 'packages/ui/src/components'), { recursive: true });
  await writeFile(path.join(root, 'packages/ui/src/components/Button.tsx'), 'export function SharedButton() { return null }');
  const transport = InMemoryTransport.createLinkedPair();
  const mcp = createMcpServer({
    guide: async () => { throw new Error('not used'); },
    listOperations: async () => service.operations.listOperations(agent),
    execute: (name, input) => service.operations.execute(name, input, agent),
    resource: async () => { throw new Error('not used'); },
  });
  const client = new Client({ name: 'w2-contracts', version: '1' });
  await mcp.connect(transport[1]);
  await client.connect(transport[0]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: { workingCopyId, ...args } });
    expect(result.isError, JSON.stringify(result.content)).toBe(false);
    return 'structuredContent' in result ? result.structuredContent : undefined;
  };
  try {
    const tools = (await client.listTools()).tools;
    expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining([
      'design_create_artboard', 'design_duplicate_artboard', 'design_set_artboard_reference', 'design_patch_files',
      'design_list_project_component_dirs', 'design_manage_project_component_dirs',
    ]));
    expect(tools.find(tool => tool.name === 'design_set_artboard_approval')?.description).toContain('ONLY on an explicit user request');
    await call('design_manage_project_component_dirs', { expectedRevision: revision, operationId: 'connect-components',
      action: 'add', relativePath: 'packages\\ui\\src\\components\\' });
    const connected = await service.workspace.revision(workingCopyId);
    await call('design_set_artboard_reference', { artboardId: 'artboard-landing-desktop', expectedRevision: connected.contentRevision,
      isReference: true, referenceNote: 'Use the header' });
    const referenced = await service.workspace.revision(workingCopyId);
    const copy = await call('design_duplicate_artboard', { expectedRevision: referenced.contentRevision, operationId: 'fork-html',
      sourceArtboardId: 'artboard-landing-desktop', targetPageId: 'page-admin', targetCanvasId: 'canvas-admin' });
    expect(copy).toMatchObject({ ok: true, data: { artboardId: expect.stringMatching(/^artboard-/) } });
    const original = await readFile(path.join(root, 'src/landing.html'), 'utf8');
    const summary = await operation('design_get_context', { workingCopyId, detail: 'summary' });
    expect(summary.referenceArtboards).toEqual([expect.objectContaining({ artboardId: 'artboard-landing-desktop' })]);
    expect(summary.componentDirs).toEqual(['packages/ui/src/components']);
    const brief = projectBriefOutputSchema.parse(await operation('design_get_project_brief', { workingCopyId, view: 'legacy', maxSamples: 1 }));
    expect(brief.referenceScreens[0]).toMatchObject({ artboardId: 'artboard-landing-desktop', referenceNote: 'Use the header' });
    expect(brief.referenceScreens[0]?.codeExcerpt).toContain('<');
    expect(brief.guardrails[0]).toContain('referenceScreens');
    expect(brief.sampleScreens.some(board => board.artboardId === 'artboard-landing-desktop')).toBe(false);
    expect(brief.projectComponentDirs.find(dir => dir.kind === 'project_relative')?.components[0]?.exports).toEqual(['SharedButton']);
    const context = await operation('design_get_context', { workingCopyId, detail: 'topology' });
    const fork = context.topology?.artboards.find(({ value }) => value.name === 'landing desktop copy')?.value;
    if (!fork) throw new Error('copy missing');
    await call('design_patch_files', { expectedRevision: context.contentRevision, operationId: 'patch-fork',
      patches: [{ path: fork.entrypoint.path, hunks: [{ oldText: '</title>', newText: ' copy</title>' }] }], changeScope: { kind: 'artboard', artboardId: fork.id } });
    expect(await readFile(path.join(root, 'src/landing.html'), 'utf8')).toBe(original);
    expect(await readFile(path.join(root, fork.entrypoint.path), 'utf8')).toContain(' copy</title>');
  } finally {
    await client.close();
    await mcp.close();
  }
});

test('a bounded reference excerpt keeps complete HTML and JSX elements', () => {
  const text = 'длинный'.repeat(200);
  expect(referenceExcerpt(`<main><section>${text}</section><button>Пример</button></main>`, 'html', 120))
    .toBe('<main><section></section><button>Пример</button></main>');
  expect(referenceExcerpt(`export const App = () => <Panel><Section>${text}</Section><Button /></Panel>;`, 'react', 24))
    .toBe('<Button />\n');
});

test('cross-page full duplication keeps unquoted local src and href dependencies', async () => {
  const source = '<!doctype html><title>Fixture</title><link href=screen.css rel=stylesheet>'
    + '<img src=cover.svg?size=wide alt="Exemplo href=label #1">';
  const previous = await service.workspace.readFile(workingCopyId, 'src/landing.html', revision);
  const edit = await operation('design_apply_changes', {
    workingCopyId, operationId: 'unquoted-source', expectedRevision: revision, changeScope: { kind: 'project' },
    changes: [
      { path: 'src/landing.html', expectedHash: previous.hash, content: source },
      { path: 'src/screen.css', expectedHash: null, content: 'body { color: #333; }' },
      { path: 'src/cover.svg', expectedHash: null, content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"/>' },
    ],
  });
  const duplicate = await operation('design_duplicate_artboard', {
    workingCopyId, operationId: 'duplicate-unquoted-source', expectedRevision: edit.contentRevision,
    sourceArtboardId: 'artboard-landing-desktop', targetCanvasId: 'canvas-admin', targetPageId: 'page-admin', cloneContent: 'full',
  });
  const cloned = await readFile(path.join(root, 'src/screens', duplicate.artboardId + '.html'), 'utf8');
  expect(cloned).toContain('href=../screen.css');
  expect(cloned).toContain('src=../cover.svg?size=wide');
  expect(cloned).toContain('alt="Exemplo href=label #1"');
  expect(await readFile(path.join(root, 'src/landing.html'), 'utf8')).toBe(source);
});

test('nearby duplication keeps the React scenario and its shared component imports on the same page', async () => {
  const sourcePath = 'src/client.tsx';
  const original = await readFile(path.join(root, sourcePath), 'utf8');
  const input = {
    workingCopyId, operationId: 'duplicate-app-error', expectedRevision: revision,
    sourceArtboardId: 'artboard-app-error', cloneContent: 'full',
    placement: { mode: 'relative', relativeToArtboardId: 'artboard-app-error', position: 'right', align: 'start', avoidOverlap: true },
  } as const;
  const result = await service.operations.execute('design_duplicate_artboard', input, human);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  const duplicate = result.data;
  expect(duplicate.artboardPatch).toMatchObject({ artboardId: duplicate.artboardId, pageId: 'page-app' });
  expect(await service.operations.execute('design_duplicate_artboard', input, human)).toEqual(result);
  const context = await operation('design_get_context', { workingCopyId, detail: 'topology' });
  const copy = context.topology?.artboards.find(({ value }) => value.id === duplicate.artboardId)?.value;
  expect(copy).toMatchObject({
    name: 'app error copy', pageId: 'page-app',
    scenario: { id: 'error', fixturePath: 'fixtures/error.json' },
    entrypoint: { kind: 'html', path: `src/screens/${duplicate.artboardId}.html` },
  });
  expect(await readFile(path.join(root, `src/${duplicate.artboardId}.tsx`), 'utf8')).toBe(original);
  expect(await readFile(path.join(root, sourcePath), 'utf8')).toBe(original);
});

test('local full duplicate uses the canvas transaction and preserves exact overlapping coordinates', async () => {
  const position = { x: 0, y: 0 };
  const input = {
    workingCopyId, operationId: 'place-desktop-copy', expectedRevision: revision,
    sourceArtboardId: 'artboard-landing-desktop', targetCanvasId: 'canvas-app', targetPageId: 'page-app',
    cloneContent: 'full', position,
  } as const;
  const result = await service.operations.execute('design_duplicate_artboard', input, human);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  const { artboardId, artboardPatch } = result.data;
  expect(artboardPatch).toMatchObject({
    artboardId, pageId: 'page-app',
    artboard: { id: artboardId, pageId: 'page-app', position },
  });
  if (!artboardPatch) throw new Error('Expected the incremental canvas receipt');
  expect(await parseFile(root, artboardPatch.path, artboardSchema)).toMatchObject({ position });
  expect(await service.operations.execute('design_duplicate_artboard', input, human)).toEqual(result);
});

test('cross-page full duplication rebases decoded HTML entities and escapes the new attribute', async () => {
  const source = '<!doctype html><title>Fixture</title><img src=images&sol;dark/../cover.svg>'
    + '<img src=images&sol;cover.svg?label=dark&#32;blue&amp;name=&quot;A&quot;>';
  const previous = await service.workspace.readFile(workingCopyId, 'src/landing.html', revision);
  const edit = await operation('design_apply_changes', {
    workingCopyId, operationId: 'entity-source', expectedRevision: revision, changeScope: { kind: 'project' },
    changes: [
      { path: 'src/landing.html', expectedHash: previous.hash, content: source },
      { path: 'src/images/cover.svg', expectedHash: null, content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"/>' },
    ],
  });
  const duplicate = await operation('design_duplicate_artboard', {
    workingCopyId, operationId: 'duplicate-entity-source', expectedRevision: edit.contentRevision,
    sourceArtboardId: 'artboard-landing-desktop', targetCanvasId: 'canvas-admin', targetPageId: 'page-admin', cloneContent: 'full',
  });
  const cloned = await readFile(path.join(root, 'src/screens', duplicate.artboardId + '.html'), 'utf8');
  expect(cloned).toContain('<img src=../images/cover.svg>');
  expect(cloned).toContain('<img src=../images/cover.svg?label=dark&#32;blue&amp;name=&quot;A&quot;>');
  expect(await readFile(path.join(root, 'src/landing.html'), 'utf8')).toBe(source);
});

test('reference section fits its MCP budget when nine reference entries have long UTF-8 paths', async () => {
  const canvas = canvasSchema.parse({ schemaVersion: 1, id: 'canvas', name: '界'.repeat(200), pagePaths: [], order: 0 });
  const page = pageSchema.parse({ schemaVersion: 1, id: 'page', name: '界'.repeat(200), canvasId: canvas.id, artboardPaths: [], order: 0 });
  const sourcePath = Array.from({ length: 15 }, () => '界'.repeat(65)).join('/') + '/screen.html';
  const source = '<!doctype html><main><h1>Reference workbook</h1></main>';
  const record = await service.workspace.revision(workingCopyId);
  const reader: SnapshotReader = {
    record: { ...record, available: true }, members: new Map(),
    readFile: async path => ({ path, content: source, hash: hashBytes(source) }),
    readBytes: async () => Buffer.from(source),
  };
  const candidates = Array.from({ length: 9 }, (_, order) => ({
    canvas, page, focused: false,
    board: artboardSchema.parse({
      schemaVersion: 1, id: `reference-${order}`, name: '界'.repeat(200), pageId: page.id, order,
      position: { x: 0, y: 0 }, viewport: { width: 500, height: 500 }, theme: 'light',
      scenario: { id: 'default' }, entrypoint: { kind: 'html', path: sourcePath },
      reference: { enabled: true, note: '界'.repeat(280) },
    }),
  }));
  const screens = await referenceScreens(reader, candidates, new SearchBudget());
  expect(mcpTextBytes({ referenceScreens: screens })).toBeLessThanOrEqual(24_576);
  expect(screens.length).toBeGreaterThan(0);
  expect(screens.length).toBeLessThanOrEqual(8);
  expect(screens.map(screen => screen.artboardId)).toEqual(candidates.slice(0, screens.length).map(({ board }) => board.id));
  expect(screens.every(screen => screen.entrypoint.path === sourcePath)).toBe(true);
});

test('local MCP cannot clone a design system to a host path or repoint the registered root', async () => {
  const original = path.join(root, 'design-system');
  const secondRoot = path.join(directory, 'second-project');
  await createDemoProject(secondRoot);
  const replacement = path.join(secondRoot, 'design-system');
  const system = await service.operations.execute('design_register_design_system', { rootPath: original }, human);
  if (!system.ok) throw new Error(JSON.stringify(system.error));
  const transport = InMemoryTransport.createLinkedPair();
  const mcp = createMcpServer({
    guide: async () => { throw new Error('not used'); },
    listOperations: async () => service.operations.listOperations(agent),
    execute: (name, input) => service.operations.execute(name, input, agent),
    resource: async () => { throw new Error('not used'); },
  });
  const client = new Client({ name: 'design-system-owner-boundary', version: '1' });
  await mcp.connect(transport[1]);
  await client.connect(transport[0]);
  try {
    const clone = 'design_clone_design_system', update = 'design_update_design_system';
    const capabilities = (await client.listTools()).tools.map(tool => tool.name);
    expect.soft(capabilities).not.toContain(clone);
    expect.soft(capabilities).not.toContain(update);
    const blockedClone = await client.callTool({ name: clone, arguments: { repository: '-invalid', destination: path.join(directory, 'unsafe-clone') } });
    const blockedUpdate = await client.callTool({ name: update, arguments: { systemId: system.data.systemId, rootPath: replacement } });
    for (const result of [blockedClone, blockedUpdate]) {
      expect.soft(result.isError).toBe(true);
      expect.soft(result.content).toEqual([expect.objectContaining({ text: expect.stringContaining('"code":"forbidden"') })]);
    }
    expect((await service.workspace.listDesignSystems())[0]?.rootPath).toBe(original);
    const ownerUpdate = await service.operations.execute(update, { systemId: system.data.systemId, rootPath: replacement }, human);
    expect(ownerUpdate).toMatchObject({ ok: true, data: { rootPath: replacement } });
    const systemId = system.data.systemId;
    const expectedName = (await service.workspace.listDesignSystems()).find(item => item.systemId === systemId)?.name;
    expect(expectedName).toBeTruthy();
    const revisions = await Promise.all(['New project system name', 'Conflicting rename'].map(name =>
      service.operations.execute(update, { systemId, name, expectedName }, human),
    ));
    expect(revisions[0]).toMatchObject({ ok: true, data: { name: 'New project system name', rootPath: replacement } });
    expect(revisions[1]).toMatchObject({ ok: false, error: { code: 'source_conflict' } });
  } finally {
    await client.close();
    await mcp.close();
  }
});
