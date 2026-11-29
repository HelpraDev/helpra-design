import { describe, expect, it } from 'vitest';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DesignError } from '../../src/contracts/common.js';
import { assertAssetClosure } from '../../src/render/asset-safety.js';
import { renderHarness } from './harness.js';
import { PREVIEW_PROTOCOL, previewEventSchema, previewPanSchema, previewZoomWheelSchema } from '../../src/contracts/render.js';

const files = (entries: Record<string, string>): Map<string, Uint8Array> => new Map(Object.entries(entries).map(([name, value]) => [name, new TextEncoder().encode(value)]));
describe('strict preview pan protocol', () => {
 const pan = { phase: 'start', pointerId: 1, button: 2, buttons: 2, screenX: 80, screenY: 90 };
 it('accepts right/middle masks, finite screen positions and matching terminal identities', () => {
  for (const button of [1, 2]) for (const phase of ['start', 'move', 'end', 'cancel']) {
   const payload = { ...pan, button, phase, buttons: phase === 'end' || phase === 'cancel' ? 0 : button === 1 ? 4 : 2 };
   expect(previewPanSchema.safeParse(payload).success).toBe(true);
   expect(previewEventSchema.safeParse({ protocol: PREVIEW_PROTOCOL, version: 1, channelId: 'channel', renderId: 'render-test', type: 'pan', payload }).success).toBe(true);
  }
  expect(previewPanSchema.safeParse({ ...pan, buttons: 3, screenX: -20.5 }).success).toBe(true);
 });
 it.each([
  { phase: 'drag' }, { pointerId: -1 }, { pointerId: 1.5 }, { button: 0 }, { button: 3 }, { buttons: -1 }, { buttons: 32 }, { buttons: 2.5 },
  { buttons: 0 }, { buttons: 1 }, { button: 1, buttons: 2 }, { phase: 'move', buttons: 0 }, { screenX: Infinity }, { screenY: NaN }, { clientX: 10 },
 ])('rejects malformed or unheld-button payload %j', (invalid) => {
  expect(previewPanSchema.safeParse({ ...pan, ...invalid }).success).toBe(false);
 });
});
describe('strict modifier-wheel preview protocol', () => {
 const wheel = { deltaY: -120.5, deltaMode: 0, clientX: 12, clientY: 25, screenX: -20, screenY: 90 };
 it('accepts only the declared finite coordinates and three delta modes', () => {
  for (const deltaMode of [0, 1, 2]) {
   const payload = { ...wheel, deltaMode };
   expect(previewZoomWheelSchema.safeParse(payload).success).toBe(true);
   expect(previewEventSchema.safeParse({ protocol: PREVIEW_PROTOCOL, version: 1, channelId: 'channel', renderId: 'render-test', type: 'zoom-wheel', payload }).success).toBe(true);
  }
 });
 it.each([
  { deltaY: Infinity }, { deltaY: '120' }, { deltaMode: -1 }, { deltaMode: 3 }, { deltaMode: 0.5 }, { clientX: NaN }, { clientY: undefined },
  { screenX: Infinity }, { screenY: -Infinity }, { deltaX: 10 }, { ctrlKey: true }, { eval: 'bad' },
 ])('rejects malformed modifier-wheel payload %j', (invalid) => {
  const payload = { ...wheel, ...invalid };
  expect(previewZoomWheelSchema.safeParse(payload).success).toBe(false);
  expect(previewEventSchema.safeParse({ protocol: PREVIEW_PROTOCOL, version: 1, channelId: 'channel', renderId: 'render-test', type: 'zoom-wheel', payload }).success).toBe(false);
 });
});
describe('closed build asset inputs', () => {
 it.each([
  ['a.css', 'body{background:url("../../../host-only.svg")}'],
  ['a.css', 'body{background:u\\72l("..\\2f ..\\2f host-only.svg")}'],
  ['a.css', '@import "data:text/css,body{background:url(../../../host-only.svg)}";'],
  ['a.css', '@import "../host-only.css";'],
  ['a.module.css', '.foo{composes:bar from "../host-only.css";color:red}'],
  ['a.css', 'body{background:image-set("../host-only.svg" 1x)}'],
  ['index.html', '<img src="../host-only.svg">'],
  ['index.html', '<meta name="twitter:image" content="../host-only.svg">'],
  ['index.html', '<meta property="og:image:url" content="../host-only.svg">'],
  ['index.html', '<style>body{background:url(../host-only.svg)}</style>'],
  ['index.html', '<img srcset="safe.png 1x, ../host-only.svg 2x">'],
  ['a.js', 'const image=new URL("../host-only.svg",import.meta.url)'],
  ['a.js', 'const image=new URL(`../${name}.svg`,import.meta.url)'],
  ['a.js', 'import(computedModule)'],
  ['a.js', 'import.meta.glob("./*.js")'],
  ['a.js', 'new URL("../host-only.svg", import . meta . url)'],
  ['a.js', 'import . meta . glob("./*.js")'],
  ['index.html', '<template><img src="../host-only.svg"></template>'],
  ['index.html', '<script type="module">import "https://host.example/module.js"</script>'],
 ])('rejects host or unbounded asset reference in %s', (name, source) => {
  expect(() => assertAssetClosure(files({ [name]: source, 'safe.png': 'x' }))).toThrow();
 });
 it('accepts declared CSS, HTML, inline module and URL asset closure', () => {
  expect(() => assertAssetClosure(files({ 'src/a.html': '<link rel="stylesheet" href="./a.css"><img src="../assets/a.svg"><script type="module">const x=new URL("../assets/a.svg",import.meta.url)</script>', 'src/a.css': '@import "./b.css";body{background:url(../assets/a.svg)}', 'src/b.css': 'body{color:red}', 'assets/a.svg': '<svg/>' }))).not.toThrow();
 });
 it('fails a real Vite build rather than serving host-only CSS or meta assets', async () => {
  const h = await renderHarness();
  try {
   const board = h.topology.artboards[0]?.value; if (!board) throw new Error('Fixture missing');
   const entry = path.join(h.root, board.entrypoint.path), original = await readFile(entry, 'utf8');
   await mkdir(path.join(h.dir, 'renderer/builds'), { recursive: true });
   await writeFile(path.join(h.dir, 'renderer/builds/host-only.svg'), '<svg>host-only-test-marker</svg>');
   for (const attack of ['<meta name="twitter:image" content="../../../host-only.svg">', '<style>body{background:url(../../../host-only.svg)}</style>', '<script type="module">import styles from "./unsafe.module.css";document.body.className=styles.foo;</script>']) {
    if (attack.includes('unsafe.module.css')) { await writeFile(path.join(h.dir, 'renderer/builds/host.css'), '.bar{--host-only-test-marker:outside}'); await writeFile(path.join(h.root, 'src/unsafe.module.css'), '.foo{composes:bar from "../../../host.css";color:red}'); }
    await writeFile(entry, original.replace('</head>', attack + '</head>'));
    try {
     const record = await h.renderer.render({ workingCopyId: h.project.workingCopyId, artboardId: board.id });
     expect(record.status).toBe('failed');
     expect(record.diagnostics.some((item) => item.code === 'path_outside_root')).toBe(true);
     expect(record.previewUrl).toBeUndefined();
    } catch (error) { expect(error).toBeInstanceOf(DesignError); expect(error).toMatchObject({ code: 'path_outside_root' }); }
   }
  } finally { await h.close(); }
 });
});
