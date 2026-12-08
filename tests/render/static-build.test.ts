import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { html as markup, parse, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import { build } from 'vite';
import { chromium } from '@playwright/test';
import { workspaceSelectionScript } from '../../src/contracts/screen-workspace-palette.js';
import { buildPreview, readBuiltFile } from '../../src/render/build.js';
import { refreshPreviewSdk } from '../../src/render/html-head.js';
import { staticAssetFiles } from '../../src/render/static-build.js';
import { assertAssetClosure } from '../../src/render/asset-safety.js';
import { historyPrefix } from '../../src/project/revisions.js';
import { offlinePackage } from '../../src/render/offline.js';
import { renderHarness } from './harness.js';
import { buildFixture } from './build-fixture.js';

vi.mock('vite', async importOriginal => {
 const vite = await importOriginal<typeof import('vite')>();
 return { ...vite, build: vi.fn(vite.build) };
});
let stateDir: string;
beforeEach(async () => { stateDir = await mkdtemp(path.join(tmpdir(), 'static-render-')); vi.mocked(build).mockClear(); });
afterEach(async () => { await rm(stateDir, { recursive: true, force: true }); });
const text = (node: Tree.Element) => node.childNodes.map(child => 'value' in child ? child.value : '').join('');
function headChildren(html: string) {
 const doc = parse(html);
 const root = doc.childNodes.find((n): n is Tree.Element => 'tagName' in n && n.tagName === 'html');
 const head = root?.childNodes.find((n): n is Tree.Element => 'tagName' in n && n.tagName === 'head');
 return head?.childNodes.filter((n): n is Tree.Element => 'tagName' in n) ?? [];
}

test('emits only the verified relative graph with static HTML, nested CSS and passive assets', async () => {
 const entry = 'boards/a.html';
 const request = buildFixture(stateDir, {
  [entry]: '<!doctype html><!-- <head> --><html title="<head>"><head title=">"><link rel="stylesheet" href="../css/a.css"><script data-helpra-sdk type="application/json">{"label":"<head>"}</script></head><body><p data-design-id="copy">Hello</p><template><img src="../pic.svg"></template></body></html>',
  'css/a.css': '@import "./b.css"; p {background-image:url(../pic.svg#fill)}',
  'css/b.css': '@font-face {font-family: demo; src:url(../font.woff2)}',
  'pic.svg': '<svg xmlns="http://www.w3.org/2000/svg"><path id="fill"/></svg>',
  'font.woff2': 'fixture', 'scenario.json': '{"label":"saved"}', 'metadata.json': '{}',
 }, entry);
 request.artboard.scenario.fixturePath = 'scenario.json';
 request.tokenCss = ':root{--tone:blue}';
 const out = await buildPreview(request);
 expect(build).not.toHaveBeenCalled();
 expect(out.files.sort()).toEqual([entry, 'css/a.css', 'css/b.css', 'font.woff2', 'pic.svg']);
 expect(out.sources.copy).toMatchObject({path:entry, line:1});
 const html = await readFile(path.join(out.root, entry), 'utf8');
 expect(html).toContain('<!-- <head> --><html title="<head>"><head title=">">');
 const children = headChildren(html);
 expect(children.map(n => n.tagName)).toEqual(['script','style','script','link','script']);
 expect(children[0]?.attrs[0]?.name).toBe('data-helpra-sdk');
 expect(text(children[1]!)).toBe(request.tokenCss);
 expect(text(children[2]!)).toContain('{"id":"default","fixture":{"label":"saved"}}');
 expect(text(children[4]!)).toBe('{"label":"<head>"}');
 expect(new Uint8Array(await readBuiltFile(out,'css/a.css'))).toEqual(request.inputs.get('css/a.css'));
 await expect(readBuiltFile(out,'scenario.json')).rejects.toMatchObject({ code:'forbidden_path' });
 await expect(readFile(path.join(out.root,'metadata.json'))).rejects.toMatchObject({ code:'ENOENT' });
 const offline = await offlinePackage([{ artboard:request.artboard, renderId:request.record.renderId, output:out }]);
 const exported = new TextDecoder().decode(offline.files[offline.mapping[0]!.file]);
 expect(exported).not.toContain('__HELPRA_DESIGN_INSPECT__');
 expect(exported).toContain('__HELPRA_SCENARIO__');
 expect(text(headChildren(exported).at(-1)!)).toBe('{"label":"<head>"}');
 // Even a listed member must still resolve inside this output.
 await unlink(path.join(out.root,'font.woff2'));
 const outside = path.join(stateDir,'other-font');
 await writeFile(outside,'other'); await symlink(outside,path.join(out.root,'font.woff2'));
 await expect(readBuiltFile(out,'font.woff2')).rejects.toMatchObject({ code:'symlink_escape' });
});

test('refreshes the owned head script and handles parser-implied head and literal markers', async () => {
 const html = '<!-- <script data-helpra-sdk>comment</script><head> --><main title="<head>">A</main>';
 const out = await buildPreview(buildFixture(stateDir, {'index.html':html}));
 const original = await readFile(path.join(out.root,out.entryFile),'utf8');
 const refreshed = refreshPreviewSdk(original,'window.refreshed=true');
 expect(text(headChildren(refreshed)[0]!)).toBe('window.refreshed=true');
 expect(refreshed).toContain('<!-- <script data-helpra-sdk>comment</script><head> -->');
 expect(build).not.toHaveBeenCalled();
});

test('uses the canonical preview directory when the configured state path has an alias', async () => {
 const directory = path.join(stateDir, 'state');
 const alias = path.join(stateDir, 'alias');
 await mkdir(directory);
 await symlink(directory, alias, 'junction');
 const output = await buildPreview(buildFixture(alias, {
  'index.html': '<script type="module">document.title = "aliased state"</script>',
 }));
 expect(build).toHaveBeenCalledOnce();
 expect(output.root).toBe(await realpath(output.root));
 expect(new TextDecoder().decode(await readBuiltFile(output, output.entryFile))).toContain('<script');
});

test.each([
 { proven: true, script: '', expected: true },
 { proven: false, script: '', expected: false },
 { proven: true, script: '<script>document.body.dataset.dynamic = "yes"</script>', expected: false },
 { proven: true, script: `<script>${workspaceSelectionScript}</script>`, expected: true },
 { proven: false, script: `<script>${workspaceSelectionScript}</script>`, expected: false },
 { proven: true, script: `<script>${workspaceSelectionScript}void 0;</script>`, expected: false },
])('adds preview readiness only with approved provenance and a passive build', async ({ proven, script, expected }) => {
 const request = buildFixture(stateDir, { 'index.html': `<main>Содержимое</main>${script}` });
 request.standardPublicScreen = proven;
 const output = await buildPreview(request);
 const html = new TextDecoder().decode(await readBuiltFile(output, output.entryFile));
 const initialization = headChildren(html).map(text).find(script => script.startsWith('window.__HELPRA_SCENARIO__='));
 expect(initialization).toBeDefined();
 expect(initialization?.includes('window.__HELPRA_SCENARIO_READY__=true;')).toBe(expected);
});

test.each([
 ['scripted HTML', {'index.html':'<script type="module">document.title="scripted"</script>'}, 'index.html'],
 ['CSS Modules', {'index.html':'<link rel="stylesheet" href="./a.module.css"><p>Module</p>','a.module.css':'.box {color:red}'}, 'index.html'],
 ['React', {'Frame.tsx':'export default function Frame(){return <p>React</p>}'}, 'Frame.tsx'],
] as const)('%s uses the real controlled Vite build', async (_name, sources, entry) => {
 const request = buildFixture(stateDir, sources, entry);
 if (entry.endsWith('.tsx')) request.artboard.entrypoint.kind = 'react';
 const out = await buildPreview(request);
 expect(build).toHaveBeenCalledOnce();
 expect(out.files).toContain(out.entryFile);
});

test.each([
 '<template><button onclick="void 0">OK</button></template>', '<script type="importmap">{}</script>',
 '<link rel="modulepreload" href="./local.js">', '<img src="/photo.png">', '<link rel="stylesheet" href="./a.css?inline">',
 '<style>.x{composes:y}</style>', '<style lang="scss">p{color:red}</style>', '<img src="blob:example">',
 '<a href="javascript:void(0)">Link</a>', '<img src="icon.svg">',
])('routes markup outside the static subset to the compiler: %s', html => {
 const request = buildFixture(stateDir, {'index.html':html,'local.js':'','photo.png':'','a.css':'',
  'icon.svg':'<svg xmlns="http://www.w3.org/2000/svg"><script>void 0</script></svg>'});
 expect(staticAssetFiles(request,assertAssetClosure(request.inputs))).toBeUndefined();
});

const svgRoot = '<svg xmlns="' + markup.NS.SVG + '"';
test.each([
 ['non-ASCII prefixed script', svgRoot + ' xmlns:界="' + markup.NS.SVG + '"><界:script/></svg>'],
 ['undeclared element prefix', svgRoot + '><界:path/></svg>'],
 ['prefixed attribute', svgRoot + ' 界:fill="red"/>'],
 ['foreign default namespace', svgRoot + '><g xmlns="urn:other"/></svg>'],
 ['mismatched end tag', svgRoot + '><g></svg>'],
 ['duplicate attribute', svgRoot + ' fill="red" fill="blue"/>'],
])('rejects %s in standalone and embedded XML without executing it', (_label, xml) => {
 for (const src of ['icon.svg', 'data:image/svg+xml,' + encodeURIComponent(xml), 'data:image/svg+xml;base64,' + Buffer.from(xml).toString('base64')]) {
  const request = buildFixture(stateDir, {'index.html':'<img src="' + src + '">','icon.svg':xml});
  expect(staticAssetFiles(request,assertAssetClosure(request.inputs))).toBeUndefined();
 }
});

test('serves passive SVG with a bare XML declaration in files and data URLs', () => {
 const xml = '<?xml version="1.0" encoding="UTF-8"?>' + svgRoot + '><path fill="url(#color)"/></svg>';
 const files = {'index.html':'<img src="icon.svg"><img src="data:image/svg+xml,' + encodeURIComponent(xml) + '">','icon.svg':xml};
 const request = buildFixture(stateDir,files);
 expect(staticAssetFiles(request,assertAssetClosure(request.inputs))).toEqual(['index.html','icon.svg']);
});

test('uses Vite for a doubled slash and loads the rewritten image in the preview', async () => {
 const h = await renderHarness(), browser = await chromium.launch();
 try {
  const board = h.topology.artboards.find(({value}) => value.entrypoint.kind === 'html')!.value;
  await writeFile(path.join(h.root,board.entrypoint.path), '<img src=".//icon.svg">');
  await writeFile(path.join(h.root,path.dirname(board.entrypoint.path),'icon.svg'), svgRoot + ' width="24" height="12"/>');
  const record = await h.renderer.render({workingCopyId:h.project.workingCopyId,artboardId:board.id});
  expect(record.status).toBe('ready');
  const page = await browser.newPage();
  await page.goto(record.previewUrl!);
  await expect.poll(() => page.locator('img').getAttribute('src')).toMatch(/assets\/icon-/);
  const dimensions = await page.locator('img').evaluate(async (image: HTMLImageElement) => {
   await image.decode();
   return [image.naturalWidth, image.naturalHeight];
  });
  expect(dimensions).toEqual([24,12]);
 } finally { await browser.close(); await h.close(); }
});

test.each([
 [{'index.html':'<img src="absent.png">'},'missing_reference'],
 [{'index.html':'<p>Static</p>','.system/state.json':'{}'},'forbidden_path'],
] as const)('validates all build inputs and closure before dispatch', async (files,code) => {
 await expect(buildPreview(buildFixture(stateDir,files))).rejects.toMatchObject({code});
 expect(build).not.toHaveBeenCalled();
});

test('revalidates cached static snapshot members and retains the last ready render on hash or size mismatch', async () => {
 const h = await renderHarness();
 try {
  const descriptor = h.topology.artboards.find(({value}) => value.entrypoint.kind === 'html')!;
  const board = descriptor.value;
  board.entrypoint.path = path.posix.join(path.posix.dirname(board.entrypoint.path), 'Carte été.html');
  await writeFile(path.join(h.root,descriptor.path), JSON.stringify(board));
  const css = path.posix.join(path.posix.dirname(board.entrypoint.path), 'card.css');
  await writeFile(path.join(h.root,board.entrypoint.path), '<link rel="stylesheet" href="card.css"><p>Saved</p>');
  await writeFile(path.join(h.root,css), 'p{color:red}');
  const workingCopyId = h.project.workingCopyId;
  const {contentRevision} = await h.workspace.revision(workingCopyId);
  await h.workspace.ensureSnapshot(workingCopyId,contentRevision);
  const request = { workingCopyId, contentRevision, artboardId:board.id };
  const ready = await h.renderer.render(request);
  expect(ready.status).toBe('ready');
  const preview = await fetch(ready.previewUrl!);
  expect(preview.status).toBe(200);
  expect(await preview.text()).toContain('<p>Saved</p>');
  const member = path.join(h.root,historyPrefix(contentRevision),'files',css);
  for (const damaged of ['p{color:tan}', 'p{}']) {
   await writeFile(member,damaged);
   const stale = await h.renderer.render(request);
   expect(stale).toMatchObject({ status:'stale', previousRenderId:ready.renderId, requestedRevision:contentRevision });
   expect(stale.diagnostics.map(d => d.code)).toContain('snapshot_unavailable');
  }
  expect(build).not.toHaveBeenCalled();
 } finally { await h.close(); }
});
