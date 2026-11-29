import { lstat, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { OperationResult } from '../../src/contracts/common.js';
import { createService } from '../../src/service/index.js';
import { getProjectBrief } from '../../src/brief/project-brief.js';
import { profileShell } from '../../src/brief/shell.js';
import { projectBriefInputSchema } from '../../src/contracts/project-brief.js';
import { createDemoProject, createWorkspaceService } from '../../src/project/index.js';
import { historyPrefix } from '../../src/project/revisions.js';
import { SearchBudget } from '../../src/search/budget.js';

describe('local project brief reads', () => {
 let directory: string, root: string, workspace: Awaited<ReturnType<typeof createWorkspaceService>>;
 beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'brief-read-'));
  root = path.join(directory, 'project');
  workspace = await createWorkspaceService({ stateDir: path.join(directory, 'state'), watch: false });
 });
 afterEach(async () => { await workspace.close(); await rm(directory, { recursive: true, force: true }); });

 test('a fresh empty working copy returns its revision without creating any history', async () => {
  const { workingCopyId, contentRevision } = await workspace.openProject({ rootPath: root, create: true });
  const history = path.join(root, '.system/history');
  const tree = await readdir(root, { recursive: true });
  await expect(lstat(history)).rejects.toMatchObject({ code: 'ENOENT' });
  const input = projectBriefInputSchema.parse({ workingCopyId });
  const brief = await getProjectBrief(workspace, input);
  expect(brief.project).toMatchObject({ workingCopyId, contentRevision, artboardCount: 0 });
  await expect(lstat(history)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readdir(root, { recursive: true })).toEqual(tree);
  await expect(getProjectBrief(workspace, { ...input, contentRevision })).rejects.toMatchObject({ code: 'snapshot_unavailable' });
 });

 test('an unsaved reader rejects a same-size source edit after revision discovery', async () => {
  await createDemoProject(root);
  const { workingCopyId } = await workspace.openProject({ rootPath: root });
  const reader = await workspace.openSnapshot(workingCopyId, undefined, { readOnly: true, budget: new SearchBudget() });
  const source = 'src/landing.html', file = path.join(root, source);
  const original = await readFile(file);
  await writeFile(file, Buffer.alloc(original.byteLength, 'x'));
  await expect(reader.readFile(source)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
  await expect(lstat(path.join(root, '.system/history'))).rejects.toMatchObject({ code: 'ENOENT' });
 });

 test('a damaged saved revision still fails closed on an unpinned read', async () => {
  const { workingCopyId, contentRevision } = await workspace.openProject({ rootPath: root, create: true });
  await workspace.ensureSnapshot(workingCopyId, contentRevision);
  const manifest = path.join(root, historyPrefix(contentRevision), 'manifest.json');
  await rm(manifest);
  await expect(getProjectBrief(workspace, projectBriefInputSchema.parse({ workingCopyId }))).rejects.toMatchObject({ code: 'snapshot_unavailable' });
  await expect(lstat(manifest)).rejects.toMatchObject({ code: 'ENOENT' });
 });

 test.each(['defaults first', 'defaults last'])('the token digest respects specificity and source order (%s)', async order => {
  await createDemoProject(root);
  const defaults = ':root { --bg: white; --ink: gray; --accent: silver; --border: tan; --space: 2px !important }';
  const themed = [
   ':root[data-theme="dark"] { --bg: black; --space: 8px }',
   '[data-theme="dark"] { --bg: purple; --ink: yellow }',
   '.dark { --accent: coral }',
   '@media (prefers-color-scheme: dark) { :root { --border: navy } }',
   '@media (prefers-color-scheme: light) { :root { --border: ivory } }',
   '.unrelated .dark { --ink: wrong }',
  ].join('\n');
  await writeFile(path.join(root, 'design-system/tokens.css'), order === 'defaults first' ? defaults + themed : themed + defaults);
  const { workingCopyId } = await workspace.openProject({ rootPath: root });
  const { designSystem: { tokens } } = await getProjectBrief(workspace, projectBriefInputSchema.parse({ workingCopyId }));
  expect(tokens?.surface).toContainEqual({ cssName: '--bg', valuesByTheme: { light: 'white', dark: 'black' } });
  const defaultsFirst = order === 'defaults first';
  expect(tokens?.text).toContainEqual({ cssName: '--ink', valuesByTheme: { light: 'gray', dark: defaultsFirst ? 'yellow' : 'gray' } });
  expect(tokens?.accent).toContainEqual({ cssName: '--accent', valuesByTheme: { light: 'silver', dark: defaultsFirst ? 'coral' : 'silver' } });
  expect(tokens?.border).toContainEqual({ cssName: '--border', valuesByTheme: { light: defaultsFirst ? 'ivory' : 'tan', dark: defaultsFirst ? 'navy' : 'tan' } });
  expect(tokens?.spacing).toContainEqual({ cssName: '--space', valuesByTheme: { light: '2px', dark: '2px' } });
 });

 test('semantic tokens lead the digest while authored CSS still overrides their values', async () => {
  await createDemoProject(root);
  const palette = Array.from({ length: 12 }, (_, index) => `--surface-${index}: white;`).join(' ');
  await writeFile(path.join(root, 'design-system/tokens.css'),
   `:root { ${palette} } [data-theme="dark"] { --hd-semantic-color-background: black; }`);
  const { workingCopyId } = await workspace.openProject({ rootPath: root });
  const brief = await getProjectBrief(workspace, projectBriefInputSchema.parse({ workingCopyId }));
  expect(brief.designSystem.tokens?.surface?.[0]).toMatchObject({
   cssName: '--hd-semantic-color-background', valuesByTheme: { dark: 'black' },
  });
 });

 test('one native component counts uses through every public alias and returns an observed example', async () => {
  await createDemoProject(root);
  await writeFile(path.join(root, 'components/index.ts'), 'export { Button as Action, Button as Send } from "./react-button/Button";');
  const file = path.join(root, 'src/client.tsx');
  const screen = (children: string) => `import { Action, Send as Deliver } from '@helpra/ui'; export default () => <main>${children}</main>;`;
  await writeFile(file, screen('<Action />'));
  const { workingCopyId } = await workspace.openProject({ rootPath: root });
  const input = projectBriefInputSchema.parse({ workingCopyId, focus: 'app desktop', maxSamples: 1 });
  for (const [markup, aliases, count] of [
   ['<Action />', ['Action'], 1], ['<Deliver />', ['Send'], 1], ['<Action /><Deliver /><Deliver />', ['Action', 'Send'], 3],
  ] as const) {
   await writeFile(file, screen(markup));
   const { sampleScreens: [sample], designSystem } = await getProjectBrief(workspace, input);
   expect(sample?.shellProfile.componentsUsed).toEqual(aliases);
   expect(designSystem.components).toEqual([expect.objectContaining({ id: 'component-react-button', exportName: aliases[0],
    usageCount: count, example: { artboardId: sample!.artboardId, path: sample!.entrypoint.path } })]);
  }
 });

 test('references and samples resolve JSX aliases through the configured library', async () => {
  await createDemoProject(root);
  const descriptor = path.join(root, 'design-system/system.json');
  await writeFile(descriptor, JSON.stringify({ ...JSON.parse(await readFile(descriptor, 'utf8')), importSpecifier: '@north/ui-kit' }));
  await writeFile(path.join(root, 'src/client.tsx'),
   'import { Button as LocalAction } from "@north/ui-kit"; export default () => <main><LocalAction /></main>;');
  const board = path.join(root, 'canvases/app/pages/main/artboards/desktop/artboard.json');
  await writeFile(board, JSON.stringify({ ...JSON.parse(await readFile(board, 'utf8')), reference: { enabled: true } }));
  const { workingCopyId } = await workspace.openProject({ rootPath: root });
  const brief = await getProjectBrief(workspace, projectBriefInputSchema.parse({ workingCopyId, maxSamples: 12 }));
  expect(brief.referenceScreens).toContainEqual(expect.objectContaining({
   artboardId: 'artboard-app-desktop', shellProfile: expect.objectContaining({ componentsUsed: ['Button'] }),
  }));
  expect(brief.sampleScreens).toContainEqual(expect.objectContaining({
   entrypoint: { kind: 'react', path: 'src/client.tsx' }, shellProfile: expect.objectContaining({ componentsUsed: ['Button'] }),
  }));
 });
});

test('fresh local onboarding saves the graph revision before pinned donor reads and captures', async () => {
 const directory = await mkdtemp(path.join(tmpdir(), 'brief-onboarding-')), root = path.join(directory, 'project');
 const service = await createService({ stateDir: path.join(directory, 'state') });
 const actor = { kind: 'agent', trustedLocal: false } as const;
 const data = <T>(result: OperationResult<T>) => {
  if (!result.ok) throw new Error(result.error.code + ' ' + result.error.message);
  return result.data;
 };
 try {
  await createDemoProject(root);
  await service.workspace.openProject({ rootPath: root });
  const [project] = data(await service.operations.execute('design_list_projects', {}, actor)).projects;
  const workingCopyId = project!.workingCopyId, history = path.join(root, '.system/history');
  await expect(lstat(history)).rejects.toMatchObject({ code: 'ENOENT' });
  const brief = data(await service.operations.execute('design_get_project_brief', { workingCopyId, view: 'legacy' }, actor));
  await expect(lstat(history)).rejects.toMatchObject({ code: 'ENOENT' });
  const guide = data(await service.operations.execute('design_get_guide', { view: 'section', section: 'designing-screens' }, actor));
  expect(guide.text).toContain('design_query_graph({workingCopyId,contentRevision,kind:"artboard",query:"screen name"})');

  if (!('sampleScreens' in brief)) throw new Error('Expected legacy project brief');
  const donors = brief.sampleScreens.slice(0, 2);
  expect(new Set(donors.map(d => d.canvasId)).size).toBe(2);
  expect(new Set(donors.map(d => d.pageId)).size).toBe(2);
  const graph = data(await service.operations.execute('design_query_graph', { workingCopyId, kind: 'artboard', query: donors[0]!.name }, actor));
  expect(graph.contentRevision).toBe(brief.project.contentRevision);
  const pin = { workingCopyId, contentRevision: graph.contentRevision };
  for (const donor of donors) {
   const selection = { ...pin, artboardId: donor.artboardId };
   const nodes = data(await service.operations.execute('design_query_graph', { ...pin, kind: 'artboard', query: donor.name }, actor));
   expect(nodes.items).toContainEqual(expect.objectContaining({ type: 'node', node: expect.objectContaining({ id: donor.artboardId }) }));
   const context = data(await service.operations.execute('design_get_context', { ...selection, detail: 'implementation' }, actor));
   expect(context.selection?.artboard.id).toBe(donor.artboardId);
   const file = data(await service.operations.execute('design_get_context', { ...selection, detail: 'files', read: 'chunk', paths: [donor.entrypoint.path] }, actor));
   expect(file.chunk?.path).toBe(donor.entrypoint.path);
   const capture = data(await service.operations.execute('design_screenshot_artboard', selection, actor));
   expect(capture).toMatchObject({ contentRevision: pin.contentRevision, artboardId: donor.artboardId, mimeType: 'image/png' });
  }
  const system = data(await service.operations.execute('design_get_system', { ...pin, detail: 'metadata' }, actor));
  expect(system.contentRevision).toBe(pin.contentRevision);
 } finally { await service.close(); await rm(directory, { recursive: true, force: true }); }
});

test('shell flags recognize containers and semantic roles while ignoring trigger and child tokens', () => {
 const profile = (source: string) => profileShell({ path: 'src/screen.html', kind: 'html' }, source, new SearchBudget()).profile;
 expect(profile('<button class="modal-trigger right-panel-toggle">Open</button><a class="sidebar-item topbar-link">Inbox</a>'))
  .toMatchObject({ hasModal: false, hasSidebar: false, hasRightPanel: false, hasHeader: false });
 expect(profile('<div class="helpra-sidebar"></div><div class="helpra-modal"></div><div class="right-panel"></div><div class="topbar"></div>'))
  .toMatchObject({ hasModal: true, hasSidebar: true, hasRightPanel: true, hasHeader: true });
 expect(profile('<aside></aside><section role="dialog"></section><header></header>'))
  .toMatchObject({ hasModal: true, hasSidebar: true, hasRightPanel: false, hasHeader: true });
});
