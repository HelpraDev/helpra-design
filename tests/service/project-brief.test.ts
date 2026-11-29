import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { createDemoProject } from '../../src/project/index.js';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { request } from 'node:http';
import { CallToolResultSchema, ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { projectBriefInputSchema, projectBriefOutputSchema } from '../../src/contracts/project-brief.js';
import { artboardSchema, canvasSchema } from '../../src/contracts/project.js';
import { createService } from '../../src/service/index.js';
import { historyPrefix } from '../../src/project/revisions.js';
import { SearchBudget } from '../../src/search/budget.js';
import { WorkBudget } from '../../src/service/work-budget.js';
import { serverFixture } from './server-harness.js';

const name = 'design_get_project_brief';
const success = z.object({ ok: z.literal(true), data: projectBriefOutputSchema });
const actor = { kind: 'agent', trustedLocal: false } as const;
let fixture: Awaited<ReturnType<typeof serverFixture>>, service: Awaited<ReturnType<typeof createService>>;
let small: string, large: string;

async function prepare(root: string, catalog: string) {
 const json = (file: string, value: unknown) => writeFile(path.join(root, file), JSON.stringify(value));
 const canvasFile = 'canvases/landing/canvas.json';
 const canvas = canvasSchema.parse(JSON.parse(await readFile(path.join(root, canvasFile), 'utf8')));
 const board = artboardSchema.parse(JSON.parse(await readFile(path.join(root, 'canvases/landing/pages/main/artboards/desktop/artboard.json'), 'utf8')));
 const pages = catalog === 'business' ? 100 : 1;
 for (let i = 0; i < pages; i++) {
  const pageId = 'page-donor-' + i, base = 'canvases/landing/pages/donor-' + i, artboardPaths: string[] = [];
  await mkdir(path.join(root, base));
  for (let j = 0; j < 4; j++) {
   const file = base + '/board-' + j + '.json';
   artboardPaths.push(file);
   await json(file, { ...board, id: 'board-' + i + '-' + j, name: j === 3 ? 'Priority message' : 'Overview', pageId, order: j, theme: j === 3 ? 'dark' : 'light' });
  }
  const file = base + '/page.json';
  canvas.pagePaths.push(file);
  await json(file, { schemaVersion: 1, canvasId: canvas.id, id: pageId, order: i + 1, artboardPaths,
   name: catalog === 'business' ? '界😀"\\'.repeat(40) + i : 'Messages' });
 }
 await json(canvasFile, canvas);
 await writeFile(path.join(root, 'components/index.ts'), 'export { Button as Action } from "./react-button/Button";');
 await writeFile(path.join(root, 'src/landing.html'), '<!doctype html><head><style>header { color:var(--ink) }</style></head><body><aside class="sidebar"></aside><header><h1>Inbox &amp; chat</h1></header><main><aside class="right-panel">Chat</aside></main></body>');
 await writeFile(path.join(root, 'src/client.tsx'), `import { Action as Send } from '@helpra/ui';
  throw new Error("Do not execute entrypoints");
  export function Other() { return <footer>Different export</footer> }
  export default () => <main><header><h2>Messages</h2></header><dialog><Send /><Send /></dialog></main>`);
}

beforeAll(async () => {
 fixture = await serverFixture(prepare);
 service = await createService(fixture);
 const copies = await service.workspace.listWorkingCopies();
 small = copies.find(c => c.projectId === fixture.works.projectId)!.workingCopyId;
 large = copies.find(c => c.projectId === fixture.business.projectId)!.workingCopyId;
}, 120000);
afterEach(() => vi.restoreAllMocks());
afterAll(async () => { await service?.close(); if (fixture) await rm(fixture.directory, { recursive: true, force: true }); });

const op = (input: Record<string,unknown>) => service.operations.execute(name, { view: "legacy", workingCopyId: small, ...input }, actor);
async function post(endpoint: string, body: unknown) {
 return new Promise<Buffer>((resolve, reject) => {
  const req = request(service.controlListenerOrigin + endpoint, { method: 'POST', headers: {
   Host: new URL(service.controlOrigin).host, Authorization: 'Bearer ' + fixture.agentToken,
   'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
  } }, res => {
   const chunks: Buffer[] = [];
   res.on('data', (chunk: Buffer) => chunks.push(chunk)); res.on('error', reject); res.on('end', () => resolve(Buffer.concat(chunks)));
  });
  req.on('error', reject); req.end(JSON.stringify(body));
 });
}
const rpc = async (method: string, params: unknown) => {
 const bytes = await post('/mcp', { jsonrpc: '2.0', id: 1, method, params });
 return z.object({ result: z.unknown() }).parse(JSON.parse(bytes.toString())).result;
};

test('published reads pin once, cover distinct canvases and pages and bias donors within each round', async () => {
 const opened = vi.spyOn(service.workspace, 'openSnapshot'), live = vi.spyOn(service.workspace, 'revision');
 const lease = vi.spyOn(WorkBudget.prototype, 'run');
 const input = { focus: 'priority MESSAGE', maxSamples: 4 };
 const brief = success.parse(await op(input)).data;
 expect(opened).toHaveBeenCalledTimes(1);
 expect(opened).toHaveBeenCalledWith(small, fixture.works.contentRevision, { requireSaved: true, readOnly: true, budget: expect.any(SearchBudget) });
 expect(live).not.toHaveBeenCalled(); expect(lease).toHaveBeenCalledOnce();
 expect(brief.project).toMatchObject({ canvasCount: 3, pageCount: 4, artboardCount: 13, componentCount: 3, themes: ['dark', 'light'] });
 expect(brief.trajectory[0]).toMatchObject({ id: 'canvas-landing', description: expect.any(String),
  pages: [{ id: 'page-landing', artboardCount: 2 }, { id: 'page-donor-0', artboardCount: 4, themes: ['dark', 'light'] }] });
 expect(brief.sampleScreens[0]).toMatchObject({ artboardId: 'board-0-3', theme: 'dark' });
 expect(new Set(brief.sampleScreens.slice(0, 3).map(s => s.canvasId)).size).toBe(3);
 expect(new Set(brief.sampleScreens.map(s => s.pageId)).size).toBe(4);
 expect(success.parse(await op({ ...input, contentRevision: fixture.works.contentRevision })).data).toEqual(brief);
 expect(success.parse(await op({ maxSamples: 1 })).data.sampleScreens[0]?.artboardId).toBe('artboard-landing-desktop');
});

test('HTML and selected JSX supply literal evidence, paired tokens and public native exports', async () => {
 const brief = success.parse(await op({ maxSamples: 3 })).data;
 expect(brief.screenComposition).toEqual({ mode: 'legacy' });
 const html = brief.sampleScreens.find(s => s.canvasId === 'canvas-landing')!;
 const react = brief.sampleScreens.find(s => s.canvasId === 'canvas-app')!;
 expect(html.shellProfile).toMatchObject({ hasHeader: true, hasSidebar: true, hasRightPanel: true, hasModal: false,
  partial: false, headings: ['Inbox & chat'], cssVariablesUsed: ['--ink'], topClasses: ['sidebar', 'right-panel'] });
 expect(react.shellProfile).toMatchObject({ hasHeader: true, hasModal: true, partial: true, headings: ['Messages'], componentsUsed: ['Action'] });
 expect(react.shellProfile.landmarkTags).not.toContain('footer');
 expect(react.nextSteps).toEqual(['design_get_context', 'design_screenshot_artboard']);
 expect(brief.designSystem.components).toEqual([expect.objectContaining({ id: 'component-react-button', name: 'React Button', exportName: 'Action',
  importSpecifier: '@helpra/ui', variants: ['primary', 'secondary'], mappingStatus: 'mapped', usageCount: 2, example: { artboardId: react.artboardId, path: react.entrypoint.path } })]);
 const background = brief.designSystem.tokens?.surface?.find(t => t.cssName === '--hd-semantic-color-background');
 expect(background?.valuesByTheme.light).toBeTruthy(); expect(background?.valuesByTheme.dark).toBeTruthy(); expect(background?.valuesByTheme.light).not.toBe(background?.valuesByTheme.dark);
 expect(brief.designSystem.documents).toContainEqual({ title: 'layout', path: 'design-system/rules/layout.md' });
 expect(brief.coverage).toEqual({ complete: false, known: 1, unknown: 12 });
 expect(brief.warnings.every(warning => !/[/\\]/u.test(warning))).toBe(true);
 const minimal = success.parse(await op({ includeTokens: false, includeComponents: false })).data;
 expect(minimal.designSystem).not.toHaveProperty('tokens'); expect(minimal.designSystem).not.toHaveProperty('components');
 expect(minimal.sampleScreens).toHaveLength(6); expect(minimal.project.componentCount).toBe(3);
});

test('large, escaped multi-page results fit the compact UTF-8 limit over both actual transports', async () => {
 const tools = ListToolsResultSchema.parse(await rpc('tools/list', {})).tools;
 expect(tools.find(t => t.name === name)).toMatchObject({ annotations: { readOnlyHint: true }, inputSchema: { required: ['workingCopyId'], additionalProperties: false } });
 const input = { view: "legacy", workingCopyId: large, maxSamples: 12 };
 const http = await post('/api/operations/' + name, input), tool = CallToolResultSchema.parse(await rpc('tools/call', { name, arguments: input }));
 expect(http.length).toBeLessThanOrEqual(65_536);
 expect(Buffer.byteLength(JSON.stringify(tool))).toBeLessThanOrEqual(65_536);
 const brief = success.parse(JSON.parse(http.toString())).data, block = tool.content[0];
 if (block?.type !== 'text') throw new Error('Expected a portable text result');
 expect(success.parse(JSON.parse(block.text)).data).toEqual(brief);
 expect(brief.project.artboardCount).toBe(409);
 expect(brief.warnings.join(' ')).toContain('shortened to fit');
 expect(brief.sampleScreens).toHaveLength(12); expect(brief.trajectory).toHaveLength(3);
});

test('transport guards cap oversized results and budget the additional MCP escaping independently', async () => {
 const execute = vi.spyOn(service.operations, 'execute');
 execute.mockResolvedValue({ ok: true, data: { text: '界'.repeat(22_000) } });
 const input = { view: "legacy", workingCopyId: small };
 const tooLarge = { ok: false, error: { code: 'resource_limit' } };
 const http = await post('/api/operations/' + name, input);
 expect(http.length).toBeLessThanOrEqual(65_536);
 expect(JSON.parse(http.toString())).toMatchObject(tooLarge);
 const escaped = { ok: false as const, error: { code: 'invalid_input', message: '\\'.repeat(20_000) } };
 execute.mockResolvedValue(escaped);
 expect(JSON.parse((await post('/api/operations/' + name, input)).toString())).toEqual(escaped);
 const tool = CallToolResultSchema.parse(await rpc('tools/call', { name, arguments: input }));
 expect(Buffer.byteLength(JSON.stringify(tool))).toBeLessThanOrEqual(65_536);
 expect(tool.isError).toBe(true);
 const block = tool.content[0];
 if (block?.type !== 'text') throw new Error('Expected a portable error result');
 expect(JSON.parse(block.text)).toMatchObject(tooLarge);
});

test('the CLI reads real theme stylesheet names and values from an ordinary local project', async () => {
 const dir = await mkdtemp(path.join(tmpdir(), 'brief-cli-')), root = path.join(dir, 'project');
 const local = await createService({ stateDir: path.join(dir, 'state'), controlPort: 0, previewPort: 0 });
 try {
  await createDemoProject(root);
  await writeFile(path.join(root, 'design-system/tokens.css'), [
   ':root, [data-theme="light"] { --bg: ivory; --ink: black; --border: silver; --accent: coral; --shadow: none; --radius: 8px; --space: 4px; --font-ui: sans-serif }',
   '[data-theme="dark"] { --bg: black; --ink: white; --shadow: 0 1px 3px black }',
   '.sample { --ink: unrelated }',
   '/*# sourceMappingURL=ignored.map */',
  ].join('\n'));
  const project = await local.workspace.openProject({ rootPath: root });
  const input = path.join(dir, 'brief.json');
  await writeFile(input, JSON.stringify({ view: "legacy", workingCopyId: project.workingCopyId, maxSamples: 1 }));
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/service/cli.ts', 'call', name, '--input', input], {
   env: { ...process.env, DESIGN_CONTROL_ORIGIN: local.controlOrigin, DESIGN_AGENT_TOKEN: local.agentToken },
  });
  const brief = success.parse(JSON.parse(stdout)).data, tokens = brief.designSystem.tokens!;
  expect(brief.project.contentRevision).toBe(project.contentRevision);
  expect(Object.keys(tokens).sort()).toEqual(['accent', 'border', 'radius', 'shadow', 'spacing', 'surface', 'text', 'typography']);
  expect(tokens.surface).toContainEqual({ cssName: '--bg', valuesByTheme: { light: 'ivory', dark: 'black' } });
  expect(tokens.text).toContainEqual({ cssName: '--ink', valuesByTheme: { light: 'black', dark: 'white' } });
  expect(tokens.spacing).toContainEqual({ cssName: '--space', valuesByTheme: { light: '4px', dark: '4px' } });
 } finally { await local.close(); await rm(dir, { recursive: true, force: true }); }
});

test('strict inputs, read budgets, missing history and linked members fail closed', async () => {
 for (const args of [{ focus: 'x'.repeat(201) }, { maxSamples: 0 }, { maxSamples: 13 }, { unexpected: true }]) {
  expect(await op(args)).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
 }
 expect(projectBriefInputSchema.safeParse({}).success).toBe(false);
 expect(await op({ contentRevision: 'sha256:' + '0'.repeat(64) })).toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } });
 const file = 'src/landing.html', saved = path.join(fixture.roots.works, historyPrefix(fixture.works.contentRevision), 'files', file);
 await rename(saved, saved + '.original');
 try {
  await writeFile(saved, ''); await truncate(saved, 4 * 1024 * 1024 + 1);
  expect(await op({ maxSamples: 1 })).toMatchObject({ ok: false, error: { code: 'resource_limit' } });
  await rm(saved); await symlink(path.join(fixture.roots.works, file), saved);
  expect(await op({ maxSamples: 1 })).toMatchObject({ ok: false, error: { code: 'forbidden_path' } });
 } finally { await rm(saved, { force: true }); await rename(saved + '.original', saved); }
});
