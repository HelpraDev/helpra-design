/** Method profile using a retained, prevalidated native fixture; no production or authenticated requests. */
import { ok } from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { z } from 'zod';
import { idSchema, revisionSchema } from '../../src/contracts/common.js';
import { operationSchemas } from '../../src/contracts/operations.js';
import { createWorkspaceService } from '../../src/project/index.js';
import { createRendererService } from '../../src/render/index.js';
import { createDesignService } from '../../src/system/index.js';
import { inspect } from '../../src/service/inspect.js';
import { runtimeSampler } from './runtime-sampler.js';

const filename = process.env.PERF_NATIVE_FIXTURE;
if (!filename) throw new Error('PERF_NATIVE_FIXTURE must identify the owned, registered native fixture');
const fixture = z.object({ stateDir: z.string(), works: z.object({ projectId: idSchema, contentRevision: revisionSchema }) }).parse(JSON.parse(await readFile(filename, 'utf8')));
const workspace = await createWorkspaceService({ stateDir: fixture.stateDir, watch: false });
// Loopback HTTP is only the isolated replay transport. Inspection remains pinned
// to the published saved revision with requireSaved and the complete audit.
const renderer = createRendererService({ workspace, stateDir: fixture.stateDir });
const preview = createServer((request, response) => { void renderer.handlePreview(request, response); });
await new Promise<void>(resolve => preview.listen(0, '127.0.0.1', resolve));
const address = preview.address();
if (!address || typeof address === 'string') throw new Error('Missing isolated preview listener');
renderer.setOrigins({ previewOrigin: `http://127.0.0.1:${address.port}`, controlOrigin: 'http://127.0.0.1:1' });
try {
 const copy = (await workspace.listWorkingCopies()).find(entry => entry.projectId === fixture.works.projectId);
 if (!copy) throw new Error('Works must already be registered in this owned fixture');
 const render = await renderer.render({ workingCopyId: copy.workingCopyId, artboardId: 'artboard-a9f63b3e38b7466e4ff1', contentRevision: fixture.works.contentRevision });
 if (render.status !== 'ready') throw new Error('Works setup render failed');
 const input = operationSchemas.design_inspect.parse({ workingCopyId: copy.workingCopyId, artboardId: render.artboardId, renderId: render.renderId });
 const design = createDesignService(workspace), reads = new Map<string, number>();
 const memory = () => ({ ...process.memoryUsage(), lifetimeMaxRssBytes: process.resourceUsage().maxRSS * 1024 });
 const phases: Record<string, { start: ReturnType<typeof memory>; end: ReturnType<typeof memory> }> = {};
 let auditMs = 0, auditMembers = 0, auditBytes = 0, liveScans = 0, domMs = 0;
 const audit = workspace.getSnapshot.bind(workspace);
 workspace.getSnapshot = async (...args) => {
  const start = performance.now();
  try { const record = await audit(...args); auditMembers += record.files.length; auditBytes += record.files.reduce((sum, file) => sum + file.size, 0); return record; }
  finally { auditMs += performance.now() - start; }
 };
 const revision = workspace.revision.bind(workspace);
 workspace.revision = async (...args) => { liveScans++; return revision(...args); };
 const open = workspace.openSnapshot.bind(workspace);
 workspace.openSnapshot = async (...args) => {
  const reader = await open(...args), mark = (file: string) => reads.set(file, reader.members.get(file)?.size ?? 0);
  return { ...reader, async readFile(file) { mark(file); return reader.readFile(file); }, async readBytes(file) { mark(file); return reader.readBytes(file); } };
 };
 const create = design.createInspection.bind(design);
 design.createInspection = async (...args) => { const start = memory(); try { return await create(...args); } finally { phases.sourceUsage = { start, end: memory() }; } };
 const dom = renderer.inspectDom.bind(renderer);
 renderer.inspectDom = async (...args) => { const start = performance.now(), memoryStart = memory(); try { return await dom(...args); } finally { domMs += performance.now() - start; phases.domReplay = { start: memoryStart, end: memory() }; } };
 const sampler = await runtimeSampler(process.env.PERF_CPU_PROFILE), cpu = process.cpuUsage(), start = performance.now();
 const output = await inspect(design, renderer, input);
 const ms = performance.now() - start, used = process.cpuUsage(cpu), runtime = await sampler.stop();
 const metrics = { ms, cpuMs: (used.user + used.system) / 1000, auditMs, domMs, liveScans, auditMembers, auditBytes, materializedMembers: reads.size, materializedBytes: [...reads.values()].reduce((a, b) => a + b, 0), htmlCssMembers: [...reads.keys()].filter(file => /\.(html?|css)$/.test(file)).length, eventLoopMaxMs: runtime.eventLoopMaxMs, eventLoopP99Ms: runtime.eventLoopP99Ms };
 if (process.env.PERF_RESULT) await writeFile(process.env.PERF_RESULT, JSON.stringify({ input, metrics, phases, output }, null, 2));
 if (process.env.PERF_INSPECTION_BASELINE) {
  const baseline = z.object({ output: z.unknown() }).parse(JSON.parse(await readFile(process.env.PERF_INSPECTION_BASELINE, 'utf8')));
  ok(isDeepStrictEqual(JSON.parse(JSON.stringify(output)), baseline.output), 'Inspection wire values differ from baseline');
 }
 console.log(JSON.stringify({ input, metrics, phases, mappingStatus: output.mappingStatus, source: output.source, coverage: output.coverage, domNodes: output.dom?.nodes.length }));
} finally {
 await renderer.close(); await new Promise<void>(resolve => preview.close(() => resolve())); await workspace.close();
}
