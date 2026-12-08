import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, test, vi } from 'vitest';
import { z } from 'zod';
import { DesignError, type OperationResult } from '../../src/contracts/common.js';
import { artboardSchema, manifestSchema } from '../../src/contracts/project.js';
import { listArtboardApprovalsOutputSchema } from '../../src/contracts/artboard-approval.js';
import { createDemoProject } from '../../src/project/demo.js';
import { hashBytes } from '../../src/project/paths.js';
import { createService } from '../../src/service/index.js';

const agent = { kind: 'agent' as const, trustedLocal: false };
const desktop = 'artboard-landing-desktop';
const mobile = 'artboard-landing-mobile';
const html = (body: string, head = '') => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
const fileAt = (canvas: string, board: string) => `canvases/${canvas}/pages/main/artboards/${board}/artboard.json`;

function data<T>(result: OperationResult<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.data;
}

async function fixture(prepare: (root: string) => Promise<void> = async () => {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'helpra-mcp-dogfood-'));
  const root = path.join(directory, 'project');
  await createDemoProject(root);
  await prepare(root);
  const service = await createService({ stateDir: path.join(directory, 'state'), controlPort: 0, previewPort: 0 });
  const project = await service.workspace.openProject({ rootPath: root });
  const { workingCopyId, contentRevision } = project;
  return { root, service, project, workingCopyId, contentRevision,
    async close() { await service.close(); await rm(directory, { recursive: true, force: true }); } };
}

async function setDoc(root: string, relative: string, schema: typeof artboardSchema, update: (original: z.output<typeof artboardSchema>) => z.output<typeof artboardSchema>) {
  const filename = path.join(root, relative);
  await writeFile(filename, JSON.stringify(update(schema.parse(JSON.parse(await readFile(filename, 'utf8'))))));
}

test('extracts a reusable HTML/CSS component and reports only actual consumers', async () => {
  const css = '.move { color: rgb(100, 20, 40) }';
  const block = '<button class="move" data-tool="move">Move me</button>';
  const f = await fixture(async root => {
    await writeFile(path.join(root, 'src/landing.html'), html(block, `<style>${css}</style>`));
    await setDoc(root, fileAt('landing', 'mobile'), artboardSchema, board => ({ ...board, entrypoint: { kind: 'html', path: 'src/alternate.html' } }));
    await writeFile(path.join(root, 'src/alternate.html'), html(block, `<style>${css}</style>`));
    await writeFile(path.join(root, 'src/admin.html'), html('<button data-preview-tool="move">Admin</button>'));
  });
  try {
    const { service, workingCopyId, contentRevision } = f;
    const op = service.operations;
    const search = data(await op.execute('design_find_elements', { workingCopyId, selector: '[data-tool="move"], [data-preview-tool="move"]' }, agent));
    expect(search.matches.map(match => match.artboardId).sort()).toEqual(['artboard-admin-desktop', 'artboard-admin-mobile', desktop, mobile]);
    const input = { workingCopyId, expectedRevision: contentRevision, operationId: 'extract-move', name: 'move-control', selector: '.move', css };
    const preview = data(await op.execute('design_extract_html_component', input, agent));
    expect(preview.initializesComponentDirs).toBe(true);
    expect(preview.consumers.flatMap(consumer => consumer.artboardIds).sort()).toEqual([desktop, mobile]);
    expect((await service.workspace.revision(workingCopyId)).contentRevision).toBe(contentRevision);
    const applied = data(await op.execute('design_extract_html_component', { ...input, mode: 'apply' }, agent));
    expect(applied.result?.impact.artboardIds).toEqual([desktop, mobile]);
    expect(await readFile(path.join(f.root, applied.componentPath), 'utf8')).toBe(block);
    expect(await readFile(path.join(f.root, 'src/landing.html'), 'utf8')).toContain('data-helpra-component-src');
    const extracted = data(await op.execute('design_find_elements', { workingCopyId, selector: '.move' }, agent));
    expect(extracted.matches.map(match => match.sourcePath)).toEqual([applied.componentPath, applied.componentPath]);
    const stylesheet = applied.stylesheetPath;
    if (!stylesheet) throw new Error('Expected shared CSS file');
    const changed = data(await op.execute('design_apply_changes', {
      workingCopyId, operationId: 'edit-move-style', expectedRevision: applied.contentRevision, changeScope: { kind: 'project' },
      changes: [{ path: stylesheet, expectedHash: hashBytes(css), content: css.replace('100', '20') }],
    }, agent));
    expect(changed.impact.artboardIds).toEqual([desktop, mobile]);
    const render = data(await op.execute('design_render', { workingCopyId, artboardId: desktop, contentRevision: changed.contentRevision }, agent));
    expect(render.status).toBe('ready');
    const previewResponse = await fetch(render.previewUrl ?? '');
    expect(await previewResponse.text()).toContain(block);
  } finally { await f.close(); }
}, 25_000);

test('shared CSS edits attribute only boards whose HTML matches changed selectors and scenario fixtures', async () => {
  const original = '.used { color: red }\n.only-other { color: blue }';
  const f = await fixture(async root => {
    await writeFile(path.join(root, 'src/shared.css'), original);
    const style = '<link rel="stylesheet" href="./shared.css">';
    await writeFile(path.join(root, 'src/landing.html'), html('<b class="used">A</b>', style));
    await writeFile(path.join(root, 'src/admin.html'), html('<b class="only-other">B</b>', style));
  });
  try {
    const { workingCopyId, contentRevision, service } = f;
    const result = data(await service.operations.execute('design_apply_changes', { workingCopyId, expectedRevision: contentRevision, operationId: 'shared-selector',
      changeScope: { kind: 'project' }, changes: [{ path: 'src/shared.css', expectedHash: hashBytes(original), content: original.replace('red', 'green') }] }, agent));
    expect(result.impact.artboardIds).toEqual([desktop, mobile]);
    const fixturePath = 'fixtures/loading.json';
    const fixture = await service.workspace.readFile(workingCopyId, fixturePath);
    const patched = data(await service.operations.execute('design_apply_changes', { workingCopyId, expectedRevision: result.contentRevision, operationId: 'edit-scenario',
      changeScope: { kind: 'project' }, changes: [{ path: fixturePath, expectedHash: fixture.hash, content: '{"state":"loading","rows":[],"message":"Wait"}' }] }, agent));
    expect(patched.impact.artboardIds).toEqual(['artboard-app-loading']);
  } finally { await f.close(); }
});

test('CSS impact includes cascade reordering alongside an unrelated declaration edit', async () => {
  const before = '.first {color:red}\n.second {color:blue}\n.other {color:red}\n.stable {color:black}';
  const after = '.second {color:blue}\n.first {color:red}\n.other {color:green}\n.stable {color:black}';
  const f = await fixture(async root => {
    const head = '<link rel="stylesheet" href="./shared.css">';
    await writeFile(path.join(root, 'src/shared.css'), before);
    await writeFile(path.join(root, 'src/landing.html'), html('<b class="first second">Cascade</b>', head));
    await writeFile(path.join(root, 'src/alternate.html'), html('<b class="stable">Unchanged</b>', head));
    await setDoc(root, fileAt('landing', 'mobile'), artboardSchema, board => ({ ...board, entrypoint: { kind: 'html', path: 'src/alternate.html' } }));
    await writeFile(path.join(root, 'src/admin.html'), html('<b class="other">Changed declaration</b>', head));
  });
  try {
    const { workingCopyId, contentRevision, service } = f;
    const result = data(await service.operations.execute('design_apply_changes', {
      workingCopyId, expectedRevision: contentRevision, operationId: 'reorder-shared-css', changeScope: { kind: 'project' },
      changes: [{ path: 'src/shared.css', expectedHash: hashBytes(before), content: after }],
    }, agent));
    expect(result.impact.artboardIds).toEqual(['artboard-admin-desktop', 'artboard-admin-mobile', desktop]);
  } finally { await f.close(); }
});

test('creates stable IDs, clones themed pairs in one receipt, and reports useful nested input errors', async () => {
  const f = await fixture();
  try {
    const { service, workingCopyId, contentRevision } = f;
    const op = service.operations;
    const create = { workingCopyId, expectedRevision: contentRevision, operationId: 'new-id',
      kind: 'create', entity: 'artboard', parentId: 'page-landing', id: 'my-new-screen', value: { emptySketch: true } } as const;
    const first = data(await op.execute('design_mutate_topology', create, agent));
    expect(await op.execute('design_mutate_topology', { ...create, expectedRevision: first.contentRevision, operationId: 'colliding-id' }, agent))
      .toMatchObject({ ok: false, error: { code: 'duplicate_id' } });
    expect(await op.execute('design_mutate_topology', { ...create, id: 'bad/id' }, agent))
      .toMatchObject({ ok: false, error: { code: 'invalid_input', details: { field: 'id', expected: expect.anything() } } });
    const duplicate = data(await op.execute('design_duplicate_artboard', { workingCopyId, operationId: 'copy-variant',
      expectedRevision: first.contentRevision, sourceArtboardId: desktop, name: 'Notifications dark', theme: 'dark',
      scenario: { id: 'notifications' }, position: { x: -2000, y: 55 },
    }, agent));
    const pair = data(await op.execute('design_batch_topology', { workingCopyId, operationId: 'copy-pair', expectedRevision: duplicate.contentRevision,
      steps: [{ kind: 'duplicate', entity: 'artboard', id: desktop, themes: ['dark', 'light'], gap: 47,
        value: { position: { x: -3000, y: 600 }, name: 'Pair', scenario: { id: 'new-state' } } }] }, agent));
    const topology = data(await op.execute('design_get_context', { workingCopyId, detail: 'topology', contentRevision: pair.contentRevision }, agent)).topology;
    const find = (id: string) => topology?.artboards.find(entry => entry.value.id === id)?.value;
    expect(find(duplicate.artboardId)).toMatchObject({ name: 'Notifications dark', scenario: { id: 'notifications' }, position: { x: -2000, y: 55 } });
    const pairBoards = pair.steps[0]?.map(({ id }) => find(id));
    expect(pairBoards?.map(board => [board?.theme, board?.position, board?.scenario.id])).toEqual([
      ['dark', { x: -3000, y: 600 }, 'new-state'], ['light', { x: -1833, y: 600 }, 'new-state'],
    ]);
    expect(await op.execute('design_get_context', { workingCopyId, detail: 'topology', contentRevision }, agent))
      .toMatchObject({ ok: false, error: { code: 'source_conflict' } });
  } finally { await f.close(); }
});

test('returns a compact catalog, source selection and revision-independent approvals', async () => {
  const f = await fixture(async root => {
    await writeFile(path.join(root, 'src/landing.html'), html('<div id="target">Hello</div>\n<section>Other</section>'));
  });
  try {
    const { service, workingCopyId, contentRevision } = f;
    await service.workspace.ensureSnapshot(workingCopyId, contentRevision);
    const op = service.operations;
    const summary = data(await op.execute('design_get_system_catalog', { workingCopyId }, agent));
    expect(summary).toHaveProperty('tokenSummary');
    expect(summary).not.toHaveProperty('tokenBuild');
    expect(data(await op.execute('design_get_system_catalog', { workingCopyId, view: 'full' }, agent))).toHaveProperty('browser.files');
    const selected = data(await op.execute('design_get_context', { workingCopyId, contentRevision, detail: 'files',
      paths: ['src/landing.html'], selector: '#target' }, agent));
    expect(selected.sourceMatches).toEqual([expect.objectContaining({ content: '<div id="target">Hello</div>' })]);
    const initial = data(await op.execute('design_list_artboard_approvals', { workingCopyId }, agent));
    const approved = data(await op.execute('design_set_artboard_approval', { workingCopyId, artboardId: desktop, status: 'approved',
      expectedRevision: contentRevision, expectedReviewRevision: initial.reviewRevision }, agent));
    expect(approved.contentRevision).toBe(contentRevision);
    expect(approved.reviewRevision).not.toBe(initial.reviewRevision);
    const original = await service.workspace.readFile(workingCopyId, 'src/landing.html');
    const edited = data(await op.execute('design_apply_changes', { workingCopyId, expectedRevision: contentRevision, operationId: 'approved-source-edit',
      changeScope: { kind: 'project' }, changes: [{ path: original.path, expectedHash: original.hash, content: original.content.replace('Hello', 'Edited') }] }, agent));
    expect(edited.contentRevision).not.toBe(contentRevision);
    expect(data(await op.execute('design_list_artboard_approvals', { workingCopyId, status: 'approved' }, agent)).artboards[0]?.artboardId).toBe(desktop);
  } finally { await f.close(); }
});

test('MCP starts review only for directly targeted edits and submits them explicitly after verification', async () => {
  const content = '<h1>Original</h1><template data-helpra-component-src="/src/banner.fragment.html"></template>';
  const sharedLink = '<link rel="stylesheet" href="./shared.css">';
  const markup = html(`<main class="desktop-only">${content}</main>`, sharedLink);
  const stylesheet = '.desktop-only { color: red }';
  const artboardStylesheet = 'h1 { font-size: 20px }';
  const fragment = '<aside>Original banner</aside>';
  const f = await fixture(async root => {
    await writeFile(path.join(root, 'src/landing.html'), markup);
    await writeFile(path.join(root, 'src/landing-mobile.html'), html(`<main>${content}</main>`, sharedLink + '<link rel="stylesheet" href="./landing-mobile.css">'));
    await setDoc(root, fileAt('landing', 'mobile'), artboardSchema, board => ({ ...board, entrypoint: { kind: 'html', path: 'src/landing-mobile.html' } }));
    await writeFile(path.join(root, 'src/shared.css'), stylesheet);
    await writeFile(path.join(root, 'src/landing-mobile.css'), artboardStylesheet);
    await writeFile(path.join(root, 'src/banner.fragment.html'), fragment);
  });
  const client = new Client({ name: 'stdio-review-fixture', version: '1' });
  const { service, workingCopyId, contentRevision } = f;
  const output = z.object({ contentRevision: z.string(), impact: z.object({ artboardIds: z.array(z.string()) }) });
  const call = async <T>(name: string, input: Record<string, unknown>, schema: z.ZodType<T>) => {
    const response = await client.callTool({ name, arguments: { workingCopyId, ...input } });
    const envelope = response.content as { type: string; text?: string }[];
    expect(response.isError, envelope[0]?.text).toBe(false);
    return z.object({ ok: z.literal(true), data: schema }).parse(JSON.parse(envelope[0]?.text ?? '{}')).data;
  };
  const list = () => call('design_list_artboard_approvals', {}, listArtboardApprovalsOutputSchema);
  const statuses = (result: Awaited<ReturnType<typeof list>>, ids = [desktop, mobile]) =>
    ids.map(id => result.artboards.find(board => board.artboardId === id)?.explicitStatus);
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ['--import', 'tsx', 'src/service/stdio.ts'],
      env: { PATH: process.env.PATH ?? '', NODE_OPTIONS: '--max-old-space-size=4096', DESIGN_CONTROL_ORIGIN: service.controlOrigin, DESIGN_AGENT_TOKEN: service.agentToken },
      stderr: 'pipe',
    }));
    data(await service.operations.execute('design_set_artboard_approval', { workingCopyId, artboardIds: [desktop, mobile],
      expectedRevision: contentRevision, status: 'approved' }, { kind: 'human', trustedLocal: true }));
    const approved = await list();
    const changeScope = { kind: 'artboard', artboardId: desktop };
    const shared = await call('design_apply_changes', {
      operationId: 'shared-css-review-test', expectedRevision: contentRevision, changeScope: { kind: 'project' },
      changes: [{ path: 'src/shared.css', expectedHash: hashBytes(stylesheet), content: stylesheet.replace('red', 'blue') }],
    }, output);
    expect(shared.impact.artboardIds).toEqual([desktop]);
    const updatedComponent = await call('design_apply_changes', {
      operationId: 'shared-component-review-test', expectedRevision: shared.contentRevision, changeScope: { kind: 'project' },
      changes: [{ path: 'src/banner.fragment.html', expectedHash: hashBytes(fragment), content: fragment.replace('Original', 'Updated') }],
    }, output);
    expect(updatedComponent.impact.artboardIds).toEqual([desktop, mobile]);
    const afterShared = await list();
    expect(afterShared.reviewRevision).toBe(approved.reviewRevision);
    expect(statuses(afterShared)).toEqual(['approved', 'approved']);

    const direct = { operationId: 'direct-review-test', expectedRevision: updatedComponent.contentRevision, changeScope,
      changes: [{ path: 'src/landing.html', expectedHash: hashBytes(markup), content: markup.replace('Original', 'Revised') }] };
    const edited = await call('design_apply_changes', direct, output);
    expect(edited.impact.artboardIds).toEqual([desktop]);
    const active = await list();
    expect(active.reviewRevision).not.toBe(afterShared.reviewRevision);
    expect(active.contentRevision).toBe(edited.contentRevision);
    expect(statuses(active)).toEqual(['in_progress', 'approved']);
    const submitted = await call('design_set_artboard_approval', { artboardId: desktop, status: 'pending_approval',
      expectedRevision: edited.contentRevision, expectedReviewRevision: active.reviewRevision }, output.extend({ reviewRevision: z.string() }));
    expect(submitted.contentRevision).toBe(edited.contentRevision);
    await call('design_apply_changes', direct, output);
    const pending = await list();
    expect(pending.reviewRevision).toBe(submitted.reviewRevision);
    expect(statuses(pending)).toEqual(['pending_approval', 'approved']);

    const styled = await call('design_apply_changes', {
      operationId: 'artboard-css-review-test', expectedRevision: pending.contentRevision, changeScope: { kind: 'artboard', artboardId: mobile },
      changes: [{ path: 'src/landing-mobile.css', expectedHash: hashBytes(artboardStylesheet), content: artboardStylesheet.replace('20', '24') }],
    }, output);
    expect(styled.impact.artboardIds).toEqual([mobile]);
    const afterStyles = await list();
    expect(afterStyles.contentRevision).toBe(styled.contentRevision);
    expect(afterStyles.reviewRevision).not.toBe(pending.reviewRevision);
    expect(statuses(afterStyles)).toEqual(['pending_approval', 'in_progress']);

    const pair = await call('design_batch_topology', {
      operationId: 'paired-review-test', expectedRevision: styled.contentRevision,
      steps: [{ kind: 'duplicate', entity: 'artboard', id: desktop, themes: ['dark', 'light'] }],
    }, output.extend({ steps: z.array(z.array(z.object({ id: z.string() }))) }));
    const ids = pair.steps.flat().map(board => board.id);
    expect(ids).toHaveLength(2);
    const afterPair = await list();
    expect(afterPair.contentRevision).toBe(pair.contentRevision);
    expect(statuses(afterPair, [...ids, desktop, mobile])).toEqual(['in_progress', 'in_progress', 'pending_approval', 'in_progress']);
  } finally { await client.close(); await f.close(); }
}, 90_000);

test.each([
  { scenario: 'returns the saved source revision', repeat: false },
  { scenario: 'preserves the warning on source receipt replay', repeat: true },
])('MCP $scenario when automatic approval storage is unavailable', async ({ repeat }) => {
  const source = 'src/landing-desktop.html';
  const markup = html('<h1>Original</h1>');
  const f = await fixture(async root => {
    await writeFile(path.join(root, source), markup);
    await setDoc(root, fileAt('landing', 'desktop'), artboardSchema, board => ({ ...board, entrypoint: { kind: 'html', path: source } }));
  });
  try {
    const { service, root, workingCopyId, contentRevision } = f;
    const approvalPath = '.system/review/artboard-approvals.json';
    const damagedState = '{';
    await service.workspace.writeMetadata(workingCopyId, approvalPath, damagedState);
    const edited = markup.replace('Original', 'Revised');
    const input = {
      workingCopyId, operationId: 'edit-with-unavailable-approval', expectedRevision: contentRevision,
      changeScope: { kind: 'artboard', artboardId: desktop } as const,
      changes: [{ path: source, expectedHash: hashBytes(markup), content: edited }],
    };
    const actor = { ...agent, channel: 'mcp' as const };
    const receipt = data(await service.operations.execute('design_apply_changes', input, actor));
    expect(receipt.contentRevision).not.toBe(contentRevision);
    expect((await service.workspace.revision(workingCopyId)).contentRevision).toBe(receipt.contentRevision);
    expect(receipt.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'review_unavailable', severity: 'warning' }),
    ]));
    expect(await readFile(path.join(root, source), 'utf8')).toBe(edited);
    if (repeat) {
      const replay = data(await service.operations.execute('design_apply_changes', input, actor));
      expect(replay).toEqual(receipt);
    }
    expect(await service.operations.execute('design_set_artboard_approval', {
      workingCopyId, artboardId: desktop, expectedRevision: receipt.contentRevision, status: 'pending_approval',
    }, actor)).toMatchObject({ ok: false, error: { code: 'review_unavailable' } });
    expect(await readFile(path.join(root, approvalPath), 'utf8')).toBe(damagedState);
  } finally { await f.close(); }
}, 20_000);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'MCP replays keep the warning while review storage can be read but cannot be written',
  async () => {
    const f = await fixture();
    const reviewDir = path.join(f.root, '.system/review');
    try {
      const { service, workingCopyId, contentRevision } = f;
      const actor = { ...agent, channel: 'mcp' as const };
      const approved = data(await service.operations.execute('design_set_artboard_approval', {
        workingCopyId, artboardId: desktop, expectedRevision: contentRevision, status: 'approved',
      }, { kind: 'human', trustedLocal: true }));
      const edit = {
        workingCopyId, expectedRevision: contentRevision, operationId: 'move-with-read-only-review',
        artboardId: desktop, position: { x: -300, y: -120 },
      };
      const editOnce = async () => data(await service.operations.execute('design_set_artboard_appearance', edit, actor));
      await chmod(reviewDir, 0o555);
      try {
        const saved = await editOnce();
        expect(saved.diagnostics).toContainEqual(expect.objectContaining({ code: 'review_unavailable' }));
        expect(await editOnce()).toEqual(saved);
        const approvals = data(await service.operations.execute('design_list_artboard_approvals', { workingCopyId }, actor));
        expect(approvals.reviewRevision).toBe(approved.reviewRevision);
      } finally { await chmod(reviewDir, 0o700); }
      expect((await editOnce()).diagnostics).not.toContainEqual(expect.objectContaining({ code: 'review_unavailable' }));
    } finally { await f.close(); }
  },
  20_000,
);

test('replaying a saved MCP edit after a review warning preserves a newer approval', async () => {
  const f = await fixture();
  try {
    const { service, workingCopyId, contentRevision } = f;
    const markInProgress = vi.spyOn(service.workspace, 'markMcpArtboardsInProgress')
      .mockRejectedValueOnce(new DesignError('review_unavailable', 'Review storage unavailable'));
    const actor = { ...agent, channel: 'mcp' as const };
    const edit = {
      workingCopyId, expectedRevision: contentRevision, operationId: 'move-with-unavailable-review',
      artboardId: desktop, position: { x: -300, y: -120 },
    };
    const saved = data(await service.operations.execute('design_set_artboard_appearance', edit, actor));
    expect(saved.diagnostics).toContainEqual(expect.objectContaining({ code: 'review_unavailable', severity: 'warning' }));
    const approved = data(await service.operations.execute('design_set_artboard_approval', {
      workingCopyId, artboardId: desktop, expectedRevision: saved.contentRevision, status: 'approved',
    }, { kind: 'human', trustedLocal: true }));
    const replay = data(await service.operations.execute('design_set_artboard_appearance', edit, actor));
    expect(replay.contentRevision).toBe(saved.contentRevision);
    expect(replay.diagnostics).not.toContainEqual(expect.objectContaining({ code: 'review_unavailable' }));
    const approvals = data(await service.operations.execute('design_list_artboard_approvals', { workingCopyId, status: 'approved' }, actor));
    expect(approvals.reviewRevision).toBe(approved.reviewRevision);
    expect(approvals.artboards).toContainEqual(expect.objectContaining({ artboardId: desktop, explicitStatus: 'approved' }));
    expect(markInProgress).toHaveBeenCalledTimes(1);
  } finally { await f.close(); }
}, 20_000);

test('an unquoted CSS import shared by two boards requires shared change scope even with one visible consumer', async () => {
  const sharedPath = 'src/shared.css';
  const sharedCss = '.desktop-only { color: red }';
  const f = await fixture(async root => {
    const sources = [
      { name: 'desktop', body: '<h1 class="desktop-only">Desktop</h1>', imports: '@import url( ./shared.css ) screen;' },
      { name: 'mobile', body: '<h1>Mobile</h1>', imports: '@import url(./shared.css);' },
    ];
    for (const { name, body, imports } of sources) {
      const entrypoint = `src/landing-${name}.html`;
      await writeFile(path.join(root, entrypoint), html(body, `<link rel="stylesheet" href="./${name}.css">`));
      await writeFile(path.join(root, `src/${name}.css`), imports);
      await setDoc(root, fileAt('landing', name), artboardSchema, board => ({ ...board, entrypoint: { kind: 'html', path: entrypoint } }));
    }
    await writeFile(path.join(root, sharedPath), sharedCss);
  });
  try {
    const { service, root, workingCopyId, contentRevision } = f;
    const actor = { ...agent, channel: 'mcp' as const };
    const cssEdit = {
      workingCopyId, expectedRevision: contentRevision, operationId: 'shared-import-scope',
      changes: [{ path: sharedPath, expectedHash: hashBytes(sharedCss), content: sharedCss.replace('red', 'blue') }],
    };
    expect(await service.operations.execute('design_apply_changes', {
      ...cssEdit, changeScope: { kind: 'artboard', artboardId: desktop },
    }, actor)).toMatchObject({ ok: false, error: { code: 'invalid_input', details: { path: sharedPath } } });
    expect(await readFile(path.join(root, sharedPath), 'utf8')).toBe(sharedCss);
    const applied = data(await service.operations.execute('design_apply_changes', { ...cssEdit, changeScope: { kind: 'project' } }, actor));
    expect(applied.impact.artboardIds).toEqual([desktop]);
  } finally { await f.close(); }
}, 20_000);

test('captures real pointer drag replay and validates a pixel threshold against saved evidence', async () => {
  const f = await fixture(async root => {
    await writeFile(path.join(root, 'src/landing.html'), html(
      '<button id="target" style="position:absolute;left:10px;top:10px;width:100px;height:60px">Move</button>',
      '<script>window.__HELPRA_SCENARIO_READY__=true;addEventListener("DOMContentLoaded",()=>{const node=document.querySelector("#target");node.addEventListener("pointerdown",e=>node.setPointerCapture(e.pointerId));node.addEventListener("pointermove",e=>{if(e.buttons)node.style.left=e.clientX+"px";});});</script>'));
  });
  try {
    const { service, workingCopyId, contentRevision } = f;
    const op = service.operations;
    const request = { workingCopyId, contentRevision, artboardId: desktop };
    const baseline = data(await op.execute('design_screenshot_artboard', request, agent));
    const interactions = [{ kind: 'drag' as const, from: { x: 50, y: 35 }, to: { x: 253, y: 35 } }];
    const moved = data(await op.execute('design_screenshot_artboard', { ...request, interactions, compareAgainst: { captureId: baseline.id } }, agent));
    expect(moved.visualDiff).toMatchObject({ passed: false, differentPixels: expect.any(Number), dimensionsMatch: true });
    expect(moved.visualDiff?.differentPixels).toBeGreaterThan(100);
    const mask = moved.visualDiff?.resource;
    if (!mask) throw new Error('Expected visual diff PNG resource');
    const png = await fetch(service.controlOrigin + mask.url, { headers: { authorization: `Bearer ${service.agentToken}` } });
    expect(png.headers.get('content-type')).toBe('image/png');
    expect(moved.warnings.map(warning => warning.code)).not.toContain('scripted_replay_uncontrolled');
    const compare = data(await op.execute('design_validate', { workingCopyId, contentRevision, artboardIds: [desktop], fullPage: false,
      interactions, compareAgainst: { captureId: moved.id } }, agent));
    expect(compare.visualDiffs?.[0]).toMatchObject({ artboardId: desktop, differentPixels: 0, passed: true });
    const failed = data(await op.execute('design_validate', { workingCopyId, contentRevision, artboardIds: [desktop], fullPage: false,
      interactions, compareAgainst: { captureId: baseline.id } }, agent));
    expect(failed.passed).toBe(false);
    expect(failed.checks.find(check => check.name === 'visual')?.status).toBe('failed');
  } finally { await f.close(); }
}, 35_000);

test('local Git commits selected paths, preserves unrelated staging and supports dry runs', async () => {
  const git = async (root: string, ...args: string[]) => (await promisify(execFile)('git', ['-C', root, ...args])).stdout.trim();
  const f = await fixture(async root => {
    await git(root, 'init', '-q');
    await git(root, 'config', 'user.name', 'Design fixture');
    await git(root, 'config', 'user.email', 'design@example.invalid');
    await git(root, 'add', '--all');
    await git(root, 'commit', '-qm', 'Fixture');
    await writeFile(path.join(root, 'src/new.html'), html('<b>New</b>'));
    await writeFile(path.join(root, 'src/admin.html'), html('<b>Staged elsewhere</b>'));
    await git(root, 'add', 'src/admin.html');
  });
  try {
    const { root, service, workingCopyId, contentRevision } = f;
    const head = await git(root, 'rev-parse', 'HEAD');
    const input = { workingCopyId, expectedRevision: contentRevision, message: 'Add shared HTML example', paths: ['src/new.html'] };
    const preview = data(await service.operations.execute('design_git_commit', { ...input, dryRun: true }, agent));
    expect(preview.previousCommit).toBe(head);
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(head);
    const result = data(await service.operations.execute('design_git_commit', input, agent));
    expect(result.commit).not.toBe(head);
    expect(await git(root, 'show', '--pretty=format:', '--name-only', 'HEAD')).toBe('src/new.html');
    expect(await git(root, 'diff', '--cached', '--name-only')).toBe('src/admin.html');
    expect(await service.operations.execute('design_git_commit', { ...input, dryRun: true, paths: ['.git/config'] }, agent))
      .toMatchObject({ ok: false, error: { code: 'forbidden_path' } });
  } finally { await f.close(); }
});

test('local Git commits tracked deletions only with a saved design base containing the path', async () => {
  const git = (root: string, ...args: string[]) => promisify(execFile)('git', ['-C', root, ...args]).then(result => result.stdout.trim());
  const designPath = 'src/retired.css';
  const otherPath = 'notes.txt';
  const f = await fixture(async root => {
    await writeFile(path.join(root, designPath), 'b {color:red}');
    await writeFile(path.join(root, otherPath), 'Tracked documentation outside the design');
    await git(root, 'init', '-q');
    await git(root, 'config', 'user.name', 'Fixture');
    await git(root, 'config', 'user.email', 'fixture@example.invalid');
    await git(root, 'add', '.');
    await git(root, 'commit', '-qm', 'Fixture');
  });
  try {
    const { root, service, workingCopyId, contentRevision: baseRevision } = f;
    await service.workspace.ensureSnapshot(workingCopyId, baseRevision);
    await git(root, 'rm', '--quiet', designPath, otherPath);
    const expectedRevision = (await service.workspace.revision(workingCopyId)).contentRevision;
    const input = { workingCopyId, expectedRevision, baseRevision, message: 'Retire obsolete design stylesheet' };
    for (const dryRun of [true, false]) {
      expect(await service.operations.execute('design_git_commit', { ...input, paths: [designPath, otherPath], dryRun }, agent))
        .toMatchObject({ ok: false, error: { code: 'forbidden_path', details: { path: otherPath } } });
    }
    expect(await service.operations.execute('design_git_commit', { ...input, paths: [designPath], baseRevision: undefined }, agent))
      .toMatchObject({ ok: false, error: { code: 'forbidden_path' } });
    data(await service.operations.execute('design_git_commit', { ...input, paths: [designPath] }, agent));
    expect(await git(root, 'show', '--pretty=format:', '--name-only', 'HEAD')).toBe(designPath);
    expect(await git(root, 'diff', '--cached', '--name-only')).toBe(otherPath);
  } finally { await f.close(); }
});

const tokenStylesheet = ':root, [data-theme="light"] { --ink: black }\n[data-theme="dark"] { --ink: white }\n';

test('authoring brief returns canonical CSS, rules, component tree and five native PNG blocks out of seven references', async () => {
  const componentDocPath = 'design-system/components/Button/README.md';
  const componentDoc = '# Button\n\nComponent-specific guidance.';
  const assetDocPath = 'design-system/assets/icons/README.md';
  const nestedRulePath = 'design-system/rules/layout/panels.md';
  const f = await fixture(async root => {
    await writeFile(path.join(root, 'design-system/tokens.css'), tokenStylesheet);
    await writeFile(path.join(root, 'design-system/tokens.json'), '{}');
    await writeFile(path.join(root, 'design-system/INTEGRATION.md'), '# Integration');
    for (const [file, content] of [[componentDocPath, componentDoc], [assetDocPath, '# Icons'], [nestedRulePath, '# Panels']] as const) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), content);
    }
    const references = [['landing', 'desktop'], ['landing', 'mobile'], ['admin', 'desktop'], ['admin', 'mobile'],
      ['app', 'empty'], ['app', 'loading'], ['app', 'error']] as const;
    await writeFile(path.join(root, 'src/reference.html'), html('<h1>Reference design</h1>'));
    for (const [canvas, board] of references) await setDoc(root, fileAt(canvas, board), artboardSchema, value => ({
      ...value, reference: { enabled: true }, viewport: { width: 320, height: 240 },
      entrypoint: { kind: 'html', path: 'src/reference.html' },
    }));
    await mkdir(path.join(root, 'project-components'));
    await writeFile(path.join(root, 'project-components/Search.tsx'), 'export function Search({ value }: { value: string }) { return <input value={value} /> }');
    const filename = path.join(root, 'design.manifest.json');
    const manifest = manifestSchema.parse(JSON.parse(await readFile(filename, 'utf8')));
    await writeFile(filename, JSON.stringify({ ...manifest, componentDirs: ['project-components'] }));
  });
  const { service, workingCopyId } = f;
  const client = new Client({ name: 'dogfood-test', version: '1' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ['--import', 'tsx', 'src/service/stdio.ts'],
      env: { PATH: process.env.PATH ?? '', NODE_OPTIONS: '--max-old-space-size=4096',
        DESIGN_CONTROL_ORIGIN: service.controlOrigin, DESIGN_AGENT_TOKEN: service.agentToken },
      stderr: 'pipe',
    }));
    const call = await client.callTool({ name: 'design_get_project_brief', arguments: { workingCopyId, canvasId: 'canvas-app' } });
    const blocks = z.array(z.object({ type: z.string(), text: z.string().optional(), mimeType: z.string().optional(),
      data: z.string().optional(), uri: z.string().optional() })).parse(call.content);
    expect(call.isError, call.isError ? blocks[0]?.text : undefined).toBe(false);
    const brief = JSON.parse(blocks[0]?.text ?? '{}');
    expect(brief).toMatchObject({ ok: true, data: {
      designSystem: { themes: ['light', 'dark'], tokens: [{ path: 'design-system/tokens.css', content: tokenStylesheet }],
        tokenFiles: expect.arrayContaining(['design-system/tokens/foundation.tokens.json', 'design-system/tokens.json', 'design-system/tokens.css']),
        documents: expect.arrayContaining([
          { path: 'design-system/INTEGRATION.md', content: '# Integration' },
          { path: nestedRulePath, content: '# Panels' },
          { path: 'design-system/rules/layout.md', content: expect.stringContaining('# layout') },
        ]),
        additionalDocs: [assetDocPath, componentDocPath],
      },
      components: { designSystem: expect.arrayContaining([expect.objectContaining({ name: 'Button', variants: ['primary', 'secondary'] })]),
        project: [expect.objectContaining({ name: 'Search', path: 'project-components/Search.tsx', props: ['value'] })] },
      remainingReferenceIds: [desktop, mobile],
    } });
    expect(brief.data.designSystem).not.toHaveProperty('cssByTheme');
    const inlineDocs = brief.data.designSystem.documents.map((doc: { path: string }) => doc.path);
    expect(inlineDocs).not.toContain(assetDocPath);
    expect(inlineDocs).not.toContain(componentDocPath);
    const fetched = await service.operations.execute('design_get_system', {
      workingCopyId, contentRevision: brief.data.project.contentRevision, browser: { kind: 'file', path: componentDocPath },
    }, agent);
    expect(fetched).toMatchObject({ ok: true, data: { browser: { kind: 'file', text: componentDoc } } });
    expect(brief.data.referenceScreens.slice(0, 3).map((ref: { canvasId: string }) => ref.canvasId)).toEqual(Array(3).fill('canvas-app'));
    expect(brief.data.referenceScreens.every((ref: object) => !('codeExcerpt' in ref))).toBe(true);
    const images = blocks.filter(block => block.type === 'image');
    expect(images).toHaveLength(5);
    const references = blocks.filter(block => block.type === 'resource_link');
    expect(references).toHaveLength(5);
    expect(references.every(ref => ref.mimeType === 'image/png')).toBe(true);
    if (!references[0]?.uri) throw new Error('No linked reference PNG');
    const fetchedImage = await client.readResource({ uri: references[0].uri });
    expect(fetchedImage.contents[0]).toMatchObject({ mimeType: 'image/png', blob: images[0]?.data });
    for (const img of images) {
      expect(img.mimeType).toBe('image/png');
      expect(Buffer.from(img.data ?? '', 'base64').subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    }
  } finally { await client.close(); await f.close(); }
}, 45_000);

test('authoring brief compiles only the supplemental CSS needed for uncovered themes', async () => {
  const css = tokenStylesheet + 'html[data-theme="night"] { --ink: gray }\n/* [data-theme="contrast"] { --ink: yellow } */';
  const f = await fixture(async root => {
    await writeFile(path.join(root, 'design-system/tokens.css'), css);
    const filename = path.join(root, 'design-system/system.json');
    const system = z.object({ tokens: z.record(z.string(), z.string()) }).loose().parse(JSON.parse(await readFile(filename, 'utf8')));
    const dark = await readFile(path.join(root, 'design-system/tokens/semantic.dark.tokens.json'), 'utf8');
    for (const theme of ['night', 'contrast']) {
      const file = `design-system/tokens/semantic.${theme}.tokens.json`;
      system.tokens[theme] = file;
      await writeFile(path.join(root, file), dark);
    }
    await writeFile(filename, JSON.stringify(system));
  });
  try {
    const brief = data(await f.service.operations.execute('design_get_project_brief', { workingCopyId: f.workingCopyId, maxReferenceImages: 0 }, agent));
    if (!('view' in brief) || brief.view !== 'authoring') throw new Error('Expected the authoring brief');
    expect(brief.designSystem.themes).toEqual(['light', 'dark', 'night', 'contrast']);
    expect(brief.designSystem.tokens).toEqual([{ path: 'design-system/tokens.css', content: css }]);
    expect(brief.designSystem.cssByTheme).toEqual({ contrast: expect.stringContaining('--hd-semantic-color-text:') });
  } finally { await f.close(); }
});

test('a valid DTCG system without tokens.css returns only resolved theme CSS', async () => {
  const f = await fixture(root => writeFile(path.join(root, 'design-system/tokens.json'), '{}'));
  try {
    const brief = data(await f.service.operations.execute('design_get_project_brief', { workingCopyId: f.workingCopyId, maxReferenceImages: 0 }, agent));
    if (!('view' in brief) || brief.view !== 'authoring') throw new Error('Expected the authoring brief');
    expect(brief.designSystem).not.toHaveProperty('tokens');
    expect(brief.designSystem).toMatchObject({ cssByTheme: {
      light: expect.stringContaining('--hd-semantic-color-text:'),
      dark: expect.stringContaining('--hd-semantic-color-text:'),
    } });
  } finally { await f.close(); }
});

test.each([true, false])('an uncompiled DTCG system falls back to JSON with combined source=%s', async combined => {
  const combinedPath = 'design-system/tokens.json';
  const dark = 'design-system/tokens/semantic.dark.tokens.json';
  const f = await fixture(async root => {
    await writeFile(path.join(root, dark), '{}');
    if (combined) await writeFile(path.join(root, combinedPath), '{"canonical":true}');
  });
  try {
    const brief = data(await f.service.operations.execute('design_get_project_brief', { workingCopyId: f.workingCopyId, maxReferenceImages: 0 }, agent));
    if (!('view' in brief) || brief.view !== 'authoring') throw new Error('Expected the authoring brief');
    expect(brief.designSystem).not.toHaveProperty('cssByTheme');
    expect(brief.designSystem.tokens?.map(token => token.path)).toEqual(combined ? [combinedPath] :
      ['design-system/tokens/foundation.tokens.json', 'design-system/tokens/semantic.light.tokens.json', dark]);
  } finally { await f.close(); }
});
