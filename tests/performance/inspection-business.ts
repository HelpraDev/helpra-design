/** Offline method profile; Artifacts checkout and all writes belong to a disposable fixture. */
import { strict as assert } from 'node:assert';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createWorkspaceService } from '../../src/project/index.js';
import { createRendererService } from '../../src/render/index.js';
import { createDesignService } from '../../src/system/index.js';
import { inspect } from '../../src/service/inspect.js';
import { runtimeSampler } from './runtime-sampler.js';

const root = process.env.PERF_ARTIFACTS_ROOT, stateDir = process.env.PERF_STATE_DIR;
if (!root || !stateDir) throw new Error('Explicit owned fixture root/state are required');
const workspace = await createWorkspaceService({ stateDir, watch: false });
const renderer = createRendererService({ workspace, stateDir });
const preview = createServer((request, response) => { void renderer.handlePreview(request, response); });
await new Promise<void>(resolve => preview.listen(0, '127.0.0.1', resolve));
const address = preview.address();
if (!address || typeof address === 'string') throw new Error('No isolated preview listener');
renderer.setOrigins({ previewOrigin: `http://127.0.0.1:${address.port}`, controlOrigin: 'http://127.0.0.1:1' });
try {
 const projectRoot = path.join(root, 'design-catalog/business');
 const registered = (await workspace.listWorkingCopies()).find(entry => entry.rootPath === projectRoot);
 const project = registered ? await workspace.getProject(registered.workingCopyId) : await workspace.openProject({ rootPath: projectRoot });
 assert.equal(project.contentRevision, 'sha256:2a700342a99e5e2ba6a40dffa3fc33b17a1eba6025a367b62b6439df9f055316');
 await workspace.ensureSnapshot(project.workingCopyId, project.contentRevision);
 const render = await renderer.render({ workingCopyId: project.workingCopyId, artboardId: 'artboard-55641429fa56ecb9f425', contentRevision: project.contentRevision, theme: 'light', scenario: 'source-import', viewport: { width: 1440, height: 900 } });
 assert.equal(render.status, 'ready');
 const input = { workingCopyId: project.workingCopyId, artboardId: render.artboardId, renderId: render.renderId, view: 'compact' as const, limit: 3 };
 const design = createDesignService(workspace);
 let auditMs = 0, auditCalls = 0, auditMembers = 0, auditBytes = 0, sourceUsageMs = 0, domMs = 0, liveScans = 0;
 const audited = workspace.getSnapshot.bind(workspace);
 workspace.getSnapshot = async (...args) => {
  const start = performance.now(); auditCalls++;
  try { const record = await audited(...args); auditMembers += record.files.length; auditBytes += record.files.reduce((sum, file) => sum + file.size, 0); return record; }
  finally { auditMs += performance.now() - start; }
 };
 const revision = workspace.revision.bind(workspace);
 workspace.revision = async (...args) => { liveScans++; return revision(...args); };
 const create = design.createInspection.bind(design);
 design.createInspection = async (...args) => { const start = performance.now(); try { return await create(...args); } finally { sourceUsageMs += performance.now() - start; } };
 const dom = renderer.inspectDom.bind(renderer);
 renderer.inspectDom = async (...args) => { const start = performance.now(); try { return await dom(...args); } finally { domMs += performance.now() - start; } };
 const sampler = await runtimeSampler(process.env.PERF_CPU_PROFILE), cpu = process.cpuUsage(), start = performance.now();
 const output = await inspect(design, renderer, input);
 const ms = performance.now() - start, used = process.cpuUsage(cpu), runtime = await sampler.stop();
 const metrics = { ms, auditMs, sourceUsageMs, domMs, auditCalls, auditMembers, auditBytes, liveScans, cpuMs: (used.user + used.system) / 1000, rssBytes: process.memoryUsage().rss, lifetimeMaxRssBytes: process.resourceUsage().maxRSS * 1024, eventLoopMaxMs: runtime.eventLoopMaxMs };
 if (process.env.PERF_INSPECTION_BASELINE) {
  const baseline: unknown = JSON.parse(await readFile(process.env.PERF_INSPECTION_BASELINE, 'utf8'));
  if (!baseline || typeof baseline !== 'object' || !('output' in baseline)) throw new Error('Missing baseline output');
  assert.deepEqual(JSON.parse(JSON.stringify(output)), baseline.output);
 }
 if (process.env.PERF_RESULT) await writeFile(process.env.PERF_RESULT, JSON.stringify({ input, metrics, output }, null, 2));
 console.log(JSON.stringify({ metrics, mappingStatus: output.mappingStatus, coverage: output.coverage, projection: output.projection }));
} finally { await renderer.close(); await new Promise<void>(resolve => preview.close(() => resolve())); await workspace.close(); }
