import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { artboardSchema, canvasSchema, pageSchema } from '../../src/contracts/project.js';

export async function largeCatalog(root: string, frames = 480, payloadMiB = 288): Promise<void> {
 const json = async (file: string, value: unknown) => {
  await mkdir(dirname(join(root, file)), { recursive: true });
  await writeFile(join(root, file), JSON.stringify(value));
 };
 const canvasPath = 'canvases/landing/canvas.json';
 const canvas = canvasSchema.parse(JSON.parse(await readFile(join(root, canvasPath), 'utf8')));
 const template = artboardSchema.parse(JSON.parse(await readFile(join(root, 'canvases/landing/pages/main/artboards/desktop/artboard.json'), 'utf8')));
 const pagePaths: string[] = [];
 for (let group = 0; group < Math.ceil(frames / 40); group++) {
  const pageId = `page-perf-${group}`, base = `canvases/landing/pages/perf-${group}`;
  const artboardPaths: string[] = [];
  for (let index = 0; index < Math.min(40, frames - group * 40); index++) {
   const ordinal = group * 40 + index, id = ordinal === 0 ? template.id : `artboard-perf-${ordinal}`;
   const file = `${base}/artboards/frame-${index}/artboard.json`, source = `src/perf-${ordinal}.html`;
   artboardPaths.push(file);
   await json(file, { ...template, id, pageId, name: `Frame ${ordinal}`, order: index,
    position: { x: (index % 4) * 696, y: Math.floor(index / 4) * 496 }, viewport: { width: 640, height: 400 },
    entrypoint: { kind: 'html', path: source } });
   await writeFile(join(root, source), `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="./perf.css"></head><body><h1>Frame ${ordinal}</h1><svg width="20" height="20"><circle cx="10" cy="10" r="8"/></svg>${'<p>Saved project content · live DOM text</p>'.repeat(1000)}<script>window.__HELPRA_SCENARIO_READY__=true</script></body></html>`);
  }
  const file = `${base}/page.json`;
  pagePaths.push(file);
  await json(file, pageSchema.parse({ schemaVersion: 1, id: pageId, canvasId: canvas.id, name: `Notes ${group}`, order: group, artboardPaths }));
 }
 await json(canvasPath, { ...canvas, pagePaths });
 await writeFile(join(root, 'src/perf.css'), 'body{margin:20px;font:16px system-ui;background:#fff;color:#222}p{margin:2px 0}');
 // Real bytes, each below the source member limit. No sparse-file shortcut in scans.
 for (let offset = 0; offset < payloadMiB; offset += 36)
  await writeFile(join(root, `assets/perf-${offset}.bin`), Buffer.alloc(Math.min(36, payloadMiB - offset) * 1024 * 1024, offset));
}
