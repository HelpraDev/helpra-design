import { createServer } from 'node:http';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { artboardSchema, manifestSchema } from '../../src/contracts/project.js';
import { atomicProjectWrite, hashBytes, jsonText } from '../../src/project/paths.js';
import { indexNavigation } from '../../src/publication/navigation.js';
import { buildPreview } from '../../src/render/build.js';
import { createRendererService } from '../../src/render/index.js';
import { prepareRenderInputs, readRenderSelection } from '../../src/render/inputs.js';
import { verifySavedPreviewMember } from '../../src/render/preview-build-paths.js';
import { activatePreviewOutput } from '../../src/render/preview-output-generation.js';
import { saveOutputManifest, saveReplayManifest, replayOutputManifest } from '../../src/render/preview-output-store.js';
import { executeStagedViteBuild } from '../../src/render/vite-build.js';
import { VitePool } from '../../src/render/vite-pool.js';
import {
 readBuildStaging, sourceStaging, viteBuildRequestSchema, viteWorkerMessageSchema, viteWorkerResponseSchema, writeBuildStaging,
} from '../../src/render/vite-protocol.js';
import { buildFixture } from './build-fixture.js';
import { renderHarness } from './harness.js';

const buildId = 'render-11111111-1111-4111-8111-111111111111';
const otherId = 'render-22222222-2222-4222-8222-222222222222';
const entryFile = 'index.html';
const receipt = { buildId, manifestHash: hashBytes('fixture') };
const request = { protocol: 1, id: 1, params: receipt };
const response = { protocol: 1, id: 1, ok: true, rssBytes: 123 };

async function temporary(run: (state: string) => Promise<void>) {
 const state = await mkdtemp(path.join(tmpdir(), 'helpra-vite-protocol-'));
 try { await run(state); }
 finally { await rm(state, { recursive: true, force: true }); }
}

async function stage(state: string, id = buildId) {
 const buildsRoot = path.join(state, 'builds');
 await mkdir(path.join(buildsRoot, id), { recursive: true });
 const html = '<main>ready</main><script type="module">document.title = "ready"</script>';
 return writeBuildStaging(buildsRoot, id, { entryFile, framework: 'html', descriptors: [] },
  new Map([[entryFile, Buffer.from(html)]]), new Map());
}

test('validates strict requests, shutdown and responses with safe sequence ids', () => {
 expect(viteBuildRequestSchema.parse(request)).toEqual(request);
 expect(viteWorkerMessageSchema.safeParse({ protocol: 1, type: 'shutdown' }).success).toBe(true);
 expect(viteWorkerResponseSchema.parse(response)).toEqual(response);
 expect(viteWorkerResponseSchema.safeParse({ ...response, ok: false, code: 'build_failed', message: 'Failed' }).success).toBe(true);
 for (const message of [
  { ...request, protocol: 2 }, { ...request, id: 0 }, { ...request, id: 1.1 },
  { ...request, id: Number.MAX_SAFE_INTEGER + 1 }, { ...request, actor: 'external' },
  { ...request, params: { ...receipt, outDir: '/tmp' } }, { ...request, params: { ...receipt, buildId: '../other' } },
  { protocol: 1, type: 'shutdown', id: 1 },
 ]) expect(viteWorkerMessageSchema.safeParse(message).success).toBe(false);
 for (const message of [
  { ...response, protocol: 2 }, { ...response, rssBytes: -1 }, { ...response, rssBytes: Infinity },
  { ...response, outputRoot: 'untrusted' }, { ...response, ok: false, message: 'Missing code' },
  { ...response, ok: false, message: '' }, { ...response, id: 0 },
 ]) expect(viteWorkerResponseSchema.safeParse(message).success).toBe(false);
});

test('rejects a receipt for a different build and refuses a linked output before writing', () => temporary(async state => {
 const params = await stage(state);
 await stage(state, otherId);
 const { buildsRoot, ...owned } = params.staging!;
 await expect(readBuildStaging(buildsRoot, { ...owned, buildId: otherId })).rejects.toMatchObject({ code: 'forbidden_path' });
 const source = path.join(buildsRoot, buildId, sourceStaging);
 const original = await readFile(path.join(source, entryFile));
 await symlink(source, params.outDir, 'dir');
 await expect(executeStagedViteBuild(buildsRoot, owned)).rejects.toMatchObject({ code: 'symlink_escape' });
 expect(await readFile(path.join(source, entryFile))).toEqual(original);
 expect((await lstat(params.outDir)).isSymbolicLink()).toBe(true);
}));

test('rejects a non-exclusive or overlapping staging destination before Vite runs', () => temporary(async state => {
 const params = await stage(state);
 const { buildsRoot, ...owned } = params.staging!;
 const snapshot = path.join(buildsRoot, buildId, sourceStaging);
 await expect(executeStagedViteBuild(buildsRoot, owned, snapshot)).rejects.toMatchObject({ code: 'forbidden_path' });
 await expect(executeStagedViteBuild(buildsRoot, owned, path.join(snapshot, '..', '..', '..', 'output'))).rejects.toMatchObject({ code: 'forbidden_path' });
 await expect(lstat(params.outDir)).rejects.toMatchObject({ code: 'ENOENT' });
}));

test('releases an aborted worker slot, serves the next build, and shuts down idle', () => temporary(async state => {
 const pool = new VitePool();
 try {
  const first = await stage(state);
  const next = await stage(state, otherId);
  const controller = new AbortController();
  const cancelled = pool.build(first, controller.signal);
  controller.abort();
  await expect(cancelled).rejects.toMatchObject({ code: 'service_unavailable' });
  await expect(pool.build(next)).resolves.toBeUndefined();
  expect(await readFile(path.join(next.outDir, entryFile), 'utf8')).toContain('<main>ready</main>');
  pool.releaseIdle();
  await vi.waitFor(() => expect(pool.stats().liveWorkers).toBe(0), { timeout: 5000 });
 } finally { await pool.close(); }
}), 15_000);

test('retires a timed-out worker without leaving a live or queued slot', () => temporary(async state => {
 const pool = new VitePool({ buildTimeoutMs: 1 });
 try {
  await expect(pool.build(await stage(state))).rejects.toMatchObject({ code: 'build_failed', message: expect.stringContaining('timed out') });
  expect(pool.stats()).toMatchObject({ liveWorkers: 0, queued: 0 });
 } finally { await pool.close(); }
}));

test('keeps a React member with an encoded space buildable', () => temporary(async state => {
 const source = 'screens/With%20space.tsx';
 const request = buildFixture(state, { [source]: 'export default function Example() { return <p>Encoded screen</p>; }' });
 request.artboard.entrypoint = { kind: 'react', path: source };
 const output = await buildPreview(request);
 expect(output.entryFile).toBe(entryFile);
 expect(output.files.some(file => file.endsWith('.js'))).toBe(true);
}));

test.each([
 ['screens/With%2520space/Main.tsx', 'invalid_input'],
 ['screens/With%2fspace/Main.tsx', 'invalid_input'],
 ['screens/%2e%2e/Main.tsx', 'forbidden_path'],
 ['screens/With%00space/Main.tsx', 'forbidden_path'],
])('rejects unsafe encoding in the React source %s before worker staging', (source, code) => temporary(async state => {
 const input = buildFixture(state, { [source]: 'export default function Main() { return null; }' });
 input.artboard.entrypoint = { kind: 'react', path: source };
 const runBuild = vi.fn();
 await expect(buildPreview(input, runBuild)).rejects.toMatchObject({ code });
 expect(runBuild).not.toHaveBeenCalled();
}));

test('renders and cold-replays relative imports from an encoded React directory', async () => {
 const artboardId = 'artboard-app-desktop';
 const boardPath = 'canvases/app/pages/main/artboards/desktop/artboard.json';
 const sourceDir = 'screens/With%20space';
 const source = sourceDir + '/Main.tsx';
 const label = sourceDir + '/label.ts';
 const h = await renderHarness(async root => {
  const board = artboardSchema.parse(JSON.parse(await readFile(path.join(root, boardPath), 'utf8')));
  await atomicProjectWrite(root, boardPath, jsonText({ ...board, entrypoint: { kind: 'react', path: source } }));
  const manifest = manifestSchema.parse(JSON.parse(await readFile(path.join(root, 'design.manifest.json'), 'utf8')));
  await atomicProjectWrite(root, 'design.manifest.json', jsonText({ ...manifest, sourceRoots: [...manifest.sourceRoots, 'screens'] }));
  await atomicProjectWrite(root, source, 'import { label } from "./label"; import "./style.css"; export default function Main() { return <p data-design-id="encoded-label">{label}</p>; }');
  await atomicProjectWrite(root, label, 'export const label = "Encoded neighbor";');
  await atomicProjectWrite(root, sourceDir + '/style.css', 'p { background-image: url(./badge.svg); }');
  await atomicProjectWrite(root, sourceDir + '/badge.svg', '<svg xmlns="http://www.w3.org/2000/svg"><rect width="8" height="8"/></svg>');
  await atomicProjectWrite(root, 'screens/With space/label.ts', 'export const label = "Wrong neighbor";');
 });
 try {
  const { workingCopyId } = h.project;
  const record = await h.renderer.render({ workingCopyId, artboardId });
  expect(record.status, JSON.stringify(record.diagnostics)).toBe('ready');
  const reader = await h.workspace.openSnapshot(workingCopyId, record.contentRevision, { requireSaved: true });
  const prepared = await prepareRenderInputs(reader, await readRenderSelection(reader, artboardId), record.theme);
  expect([...prepared.inputs.keys()]).toContain(label);
  expect(record.dependencyDigest).toBe(prepared.dependencyDigest);
  const inspect = { renderId: record.renderId, nodeId: 'encoded-label' };
  expect((await h.renderer.inspectDom(inspect)).nodes[0]?.text).toBe('Encoded neighbor');

  const stateDir = path.join(h.dir, 'renderer');
  await h.renderer.close();
  await rm(path.join(stateDir, 'builds', record.renderId), { recursive: true });
  await atomicProjectWrite(h.root, label, 'export const label = "Changed live source";');
  const restarted = createRendererService({ workspace: h.workspace, stateDir });
  const preview = createServer((req, res) => { void restarted.handlePreview(req, res); });
  try {
   await new Promise<void>(resolve => preview.listen(0, '127.0.0.1', resolve));
   const address = preview.address();
   if (!address || typeof address === 'string') throw new Error('No replay test port');
   restarted.setOrigins({ previewOrigin: 'http://127.0.0.1:' + address.port, controlOrigin: h.controlOrigin });
   expect((await restarted.inspectDom(inspect)).nodes[0]?.text).toBe('Encoded neighbor');
   expect(await restarted.getRender(record.renderId)).toMatchObject({
    status: 'ready', dependencyDigest: record.dependencyDigest, contentRevision: record.contentRevision,
   });
  } finally {
   await restarted.close();
   await new Promise<void>(resolve => preview.close(() => resolve()));
  }
 } finally { await h.close(); }
});

test.each(['full', 'published'])('excludes all topology descriptors from runtime inputs with %s selection', async mode => {
 const artboardId = 'artboard-app-desktop';
 const entry = 'src/client.tsx';
 const siblingPage = 'canvases/admin/pages/main/page.json';
 const siblingBoard = 'canvases/app/pages/main/artboards/mobile/artboard.json';
 const dataFile = 'src/data/page.json';
 const fixture = 'src/data/scenario.json';
 function source(imports: string): string {
  return `import data from "./data/page.json"; ${imports} export default function Main() { return <p>{data.label}</p>; }`;
 }
 const h = await renderHarness(async root => {
  const file = 'canvases/app/pages/main/artboards/desktop/artboard.json';
  const board = artboardSchema.parse(JSON.parse(await readFile(path.join(root, file), 'utf8')));
  await atomicProjectWrite(root, file, jsonText({ ...board, scenario: { ...board.scenario, fixturePath: fixture } }));
  await atomicProjectWrite(root, fixture, '{}');
  await atomicProjectWrite(root, dataFile, '{"label":"Runtime data"}');
  await atomicProjectWrite(root, entry, source(`import "../${siblingPage}"; import "../${siblingBoard}";`));
 });
 try {
  const reader = await h.workspace.openSnapshot(h.project.workingCopyId, h.project.contentRevision);
  const location = indexNavigation(h.topology).get(artboardId);
  expect(location).toBeDefined();
  const selection = await readRenderSelection(reader, artboardId, mode === 'published' ? location : undefined);
  const prepared = await prepareRenderInputs(reader, selection, 'light');
  expect(new Set(prepared.descriptors)).toEqual(new Set([
   'design.manifest.json', 'design.lock.json', 'design-system/system.json',
   ...[h.topology.canvases, h.topology.pages, h.topology.artboards].flatMap(group => group.map(item => item.path)),
  ]));
  expect(prepared.inputs.has(siblingPage)).toBe(true);
  expect(prepared.inputs.has(siblingBoard)).toBe(true);
  const stateDir = path.join(h.dir, 'topology-builds');
  function build(imports: string) {
   const { record, controlOrigin } = buildFixture(stateDir, {});
   const inputs = new Map(prepared.inputs).set(entry, Buffer.from(source(imports)));
   return buildPreview({ ...prepared, stateDir, record, controlOrigin, artboard: selection.artboard, inputs });
  }
  for (const descriptor of [siblingPage, siblingBoard, fixture]) {
   await expect(build(`import "../${descriptor}";`), descriptor).rejects.toMatchObject({ code: 'missing_reference' });
  }
  const output = await build('');
  const chunks = await Promise.all(output.files.filter(file => file.endsWith('.js')).map(file => readFile(path.join(output.root, file), 'utf8')));
  expect(chunks.join('')).toContain('Runtime data');
 } finally { await h.close(); }
});

test('accepts legacy and generation-local manifests and rejects stale provenance and entry', () => temporary(async state => {
 const { record } = buildFixture(state, { [entryFile]: '<main/>' });
 record.renderId = buildId;
 record.previewUrl = 'http://127.0.0.1/renders/' + buildId + '/' + entryFile;
 const builds = path.join(state, 'builds');
 const legacy = path.join(builds, buildId, 'output');
 const output = { root: legacy, entryFile, files: [entryFile], sources: {}, diagnostics: [] };
 await mkdir(legacy, { recursive: true });
 await mkdir(path.join(state, 'renders'));
 await saveOutputManifest(state, record, output);
 await expect(verifySavedPreviewMember(state, record)).resolves.toBe(entryFile);
 const staged = path.join(builds, otherId, 'output');
 await mkdir(staged, { recursive: true });
 const selected = await activatePreviewOutput(builds, buildId, staged);
 await expect(verifySavedPreviewMember(state, record)).rejects.toMatchObject({ code: 'render_not_found' });
 await saveReplayManifest({ ...record, renderId: otherId }, { ...output, root: selected });
 await expect(verifySavedPreviewMember(state, record)).rejects.toMatchObject({ code: 'render_not_found' });
 await rm(path.join(selected, replayOutputManifest));
 await saveReplayManifest(record, { ...output, root: selected });
 await expect(verifySavedPreviewMember(state, record)).resolves.toBe(entryFile);
 await expect(verifySavedPreviewMember(state, { ...record, previewUrl: record.previewUrl.replace(entryFile, 'other.html') }))
  .rejects.toMatchObject({ code: 'render_not_found' });
 await writeFile(path.join(selected, replayOutputManifest), '{"invalid":true}');
 await expect(verifySavedPreviewMember(state, record)).rejects.toMatchObject({ code: 'render_not_found' });
}));

test('renderer refuses to issue a saved URL when the selected generation has only the legacy fallback manifest', async () => {
 const h = await renderHarness();
 try {
  const record = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: h.topology.artboards[0]!.value.id });
  expect(record.status).toBe('ready');
  const builds = path.join(h.dir, 'renderer', 'builds');
  const staged = path.join(builds, otherId, 'output');
  await mkdir(staged, { recursive: true });
  await activatePreviewOutput(builds, record.renderId, staged);
  await expect(h.renderer.getRender(record.renderId)).rejects.toMatchObject({ code: 'render_not_found' });
 } finally { await h.close(); }
});
