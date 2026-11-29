import { validateOrigins } from '../contracts/origins.js';
import { randomUUID } from 'node:crypto';
import { access, cp, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DesignError, type Diagnostic } from '../contracts/common.js';
import { renderRecordSchema, renderRequestSchema, type AnnotationProvider, type DomInspection, type RenderRecord, type RenderRequest } from '../contracts/render.js';
import { FileCache } from '../project/file-cache.js';
import { hashBytes, isMissing } from '../project/paths.js';
import { VitePool } from './vite-pool.js';
import { buildPreview, permittedFile } from './build.js';
import type { BuiltOutput } from './build.types.js';
import { persistedBuiltOutputSchema } from './build.schemas.js';
import { RENDERER_VERSION } from './module-policy.constants.js';
import { prepareRenderInputs, readRenderSelection, RenderTokenCache } from './inputs.js';
import { createCapture } from './capture.js';
import { exportProject } from './export.js';
import { previewHandler } from './preview.js';
import { ReplayBrowser } from './replay.js';
import { ResourceStore } from './resources.js';
import type { RendererOptions, LocalRendererService } from './renderer.types.js';

export type { RendererOptions, LocalRendererService } from './renderer.types.js';
function frameKey(record: Pick<RenderRecord, 'workingCopyId' | 'artboardId' | 'contentRevision'>) {
 return JSON.stringify([record.workingCopyId, record.artboardId]);
}
function renderKey(record: Pick<RenderRecord, 'workingCopyId' | 'artboardId' | 'contentRevision' | 'theme' | 'scenario' | 'viewport'>) {
 return JSON.stringify([frameKey(record), record.contentRevision, record.theme, record.scenario, record.viewport]);
}
function buildReuseKey(record: Pick<RenderRecord, 'workingCopyId' | 'artboardId' | 'contentRevision' | 'theme' | 'scenario' | 'viewport' | 'rendererVersion' | 'dependencyDigest'>) {
 return JSON.stringify([record.workingCopyId, record.artboardId, record.theme, record.scenario, record.viewport, record.rendererVersion, record.dependencyDigest]);
}
function remember<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
 map.delete(key);
 map.set(key, value);
 const oldest = map.keys().next();
 if (map.size > limit && !oldest.done) map.delete(oldest.value);
}

async function cloneBuiltOutput(
 stateDir: string,
 sourceRecord: RenderRecord,
 sourceOutput: BuiltOutput,
 targetRecord: RenderRecord,
): Promise<BuiltOutput | undefined> {
 const sourceEntryPath = path.join(sourceOutput.root, sourceOutput.entryFile);
 await access(sourceEntryPath);
 const entryHtml = await readFile(sourceEntryPath, 'utf8');
 if (!entryHtml.includes(sourceRecord.renderId) || !entryHtml.includes(sourceRecord.channelId)) return undefined;
 const buildRoot = path.join(await realpath(stateDir), 'builds', targetRecord.renderId);
 const outDir = path.join(buildRoot, 'output');
 await mkdir(buildRoot, { recursive: true });
 try {
  await cp(sourceOutput.root, outDir, { recursive: true });
  const updatedHtml = entryHtml
   .replaceAll(sourceRecord.renderId, targetRecord.renderId)
   .replaceAll(sourceRecord.channelId, targetRecord.channelId);
  await writeFile(path.join(outDir, sourceOutput.entryFile), updatedHtml);
  return { ...sourceOutput, root: outDir };
 } catch (error) {
  await rm(buildRoot, { recursive: true, force: true });
  throw error;
 }
}
export function createRendererService(options: RendererOptions): LocalRendererService {
 const { workspace } = options;
 const budget = options.mode !== 'local' && options.mode !== undefined ? { pixels: 16_777_216, exportTargets: 10, exportBytes: 64 * 1024 * 1024 } : undefined;
 const stateWarnings: Diagnostic[] = [];
 const INSPECT_CACHE_LIMIT = 64;
 const readyByBuild = new Map<string, { renderId: string; createdAt: string }>();
 const readyByRevision = new Map<string, { renderId: string; createdAt: string }>();
 const records = new Map<string, RenderRecord>();
 const outputs = new Map<string, BuiltOutput>();
 const latest = new Map<string, RenderRecord>();
 const pending = new Map<string, Promise<RenderRecord>>();
 const inspectCache = new Map<string, DomInspection>();
 const pendingInspections = new Map<string, Promise<DomInspection>>();
 const browser = new ReplayBrowser();
 const vitePool = new VitePool();
 const tokenCache = new RenderTokenCache();
 const previewCache = new FileCache();
 const resources = new ResourceStore(options.stateDir);
 let origins = { controlOrigin: options.controlOrigin ?? 'http://127.0.0.1:0', previewOrigin: options.previewOrigin ?? 'http://127.0.0.1:0' };
 let closing = false;
 let closePromise: Promise<void> | undefined;
 const active = new Set<Promise<unknown>>();
 const assertOpen = (): void => { if (closing) throw new DesignError('service_unavailable', 'Renderer is closed'); };
 const run = <T>(operation: () => Promise<T>): Promise<T> => {
  if (closing) return Promise.reject(new DesignError('service_unavailable', 'Renderer is closed'));
  const task = Promise.resolve().then(operation);
  active.add(task);
  void task.then(() => { active.delete(task); }, () => { active.delete(task); });
  return task;
 };
 let annotationProvider: AnnotationProvider | undefined;
 const assertRenderId = (id: string): void => { if (!/^render-[a-f0-9-]{36}$/.test(id)) throw new DesignError('render_not_found', 'Render unavailable'); };
 const indexReady = (record: RenderRecord): void => {
  if (record.status !== 'ready') return;
  const pointer = { renderId: record.renderId, createdAt: record.createdAt };
  const rememberLatest = (index: typeof readyByBuild, key: string): void => {
   const previous = index.get(key);
   if (!previous || previous.createdAt <= pointer.createdAt) remember(index, key, pointer, 8192);
  };
  rememberLatest(readyByBuild, buildReuseKey(record));
  rememberLatest(readyByRevision, JSON.stringify([renderKey(record), record.rendererVersion, record.dependencyDigest]));
  const key = frameKey(record);
  const previous = latest.get(key);
  if (!previous || previous.createdAt <= record.createdAt) remember(latest, key, record, 2048);
 };
 let loaded: Promise<void> | undefined;
 const loadRecords = (): Promise<void> => loaded ??= (async () => {
  let names: string[];
  try { names = await readdir(path.join(options.stateDir, 'renders')); } catch (error) { if (isMissing(error)) return; throw error; }
  const files = names.filter(name => /^render-[a-f0-9-]{36}\.json$/.test(name));
  for (let offset = 0; offset < files.length; offset += 16) {
   const batch = await Promise.allSettled(files.slice(offset, offset + 16).map(async name =>
    renderRecordSchema.parse(JSON.parse(await readFile(path.join(options.stateDir, 'renders', name), 'utf8')) as unknown)));
   for (const result of batch) {
    if (result.status === 'fulfilled') {
     const record = result.value;
     remember(records, record.renderId, record, 512);
     indexReady(record);
    } else if (!stateWarnings.length) {
     stateWarnings.push({ code: 'render_record_unavailable', severity: 'warning', message: 'A persisted render record could not be loaded and was skipped.' });
    }
   }
  }

 })().catch((error: unknown) => { loaded = undefined; throw error; });
 const getRender = async (id: string): Promise<RenderRecord> => {
  assertRenderId(id);
  await loadRecords();
  let record = records.get(id);
  if (!record) {
   try { record = renderRecordSchema.parse(JSON.parse(await readFile(path.join(options.stateDir, 'renders', `${id}.json`), 'utf8')) as unknown); remember(records, id, record, 512); }
   catch { throw new DesignError('render_not_found', 'Render unavailable'); }
  }
  const prefix = `/renders/${id}/`;
  // Validate the stored literal member name before the browser URL-encodes spaces or Unicode.
  const previewPath = record.previewUrl ? /^https?:\/\/[^/?#]+(\/[^?#]*)$/.exec(record.previewUrl)?.[1] : prefix + 'index.html';
  if (!previewPath?.startsWith(prefix) || previewPath.includes('%') || !permittedFile(previewPath.slice(prefix.length))) throw new DesignError('render_not_found', 'Persisted preview path is invalid');
  return { ...record, ...(record.status === 'ready' ? { previewUrl: `${origins.previewOrigin}${previewPath}` } : {}) };
 };
 const getOutput = async (id: string): Promise<BuiltOutput> => {
  await getRender(id);
  const output = outputs.get(id);
  if (output) return output;
  try {
   const unknown: unknown = JSON.parse(await readFile(path.join(options.stateDir, 'renders', `${id}.output.json`), 'utf8'));
   const stored = persistedBuiltOutputSchema.parse(unknown);
   const restored = { ...stored, root: path.join(await realpath(options.stateDir), 'builds', id, 'output') };
   remember(outputs, id, restored, 128); return restored;
  } catch { throw new DesignError('render_not_found', 'Rendered output metadata is missing or corrupt'); }
 };
 const save = async (record: RenderRecord, output?: BuiltOutput): Promise<void> => {
  await mkdir(path.join(options.stateDir, 'renders'), { recursive: true });
  if (output) {
   const metadata = path.join(options.stateDir, 'renders', `${record.renderId}.output.json`);
   const staging = metadata + `.${randomUUID()}.tmp`;
   await writeFile(staging, JSON.stringify(output)); await rename(staging, metadata);
  }
  const target = path.join(options.stateDir, 'renders', `${record.renderId}.json`);
  const temporary = target + `.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(record)); await rename(temporary, target);
  if (output) remember(outputs, record.renderId, output, 128);
  remember(records, record.renderId, record, 512);
  indexReady(record);
 };
 const render = async (raw: RenderRequest): Promise<RenderRecord> => {
  const input = renderRequestSchema.parse(raw);
  await loadRecords();
  const revision = input.contentRevision ?? (options.mode === 'server' ? await options.publishedRevision?.(input.workingCopyId) : undefined) ?? (await workspace.revision(input.workingCopyId)).contentRevision;
  const location = await options.selectionLocation?.(input.workingCopyId, input.artboardId, revision);
  const reader = await workspace.openSnapshot(input.workingCopyId, revision, { requireSaved: options.mode === 'server' && Boolean(options.selectionLocation) });
  const selection = await readRenderSelection(reader, input.artboardId, location);
  const { manifest, artboard } = selection;
  const registered = (await workspace.listWorkingCopies()).find((entry) => entry.workingCopyId === input.workingCopyId);
  if (!registered || registered.projectId !== manifest.projectId) throw new DesignError('source_conflict', 'Saved manifest differs from the registered project');
  const snapshot = reader.record;
  const theme = input.theme ?? artboard.theme, scenario = input.scenario ?? artboard.scenario.id, viewport = input.viewport ?? artboard.viewport;
  const identity = { workingCopyId: input.workingCopyId, artboardId: input.artboardId, contentRevision: revision, theme, scenario, viewport };
  const key = renderKey(identity);
  const existing = pending.get(key); if (existing) return existing;
  const job = async (): Promise<RenderRecord> => {
   const record: RenderRecord = { renderId: `render-${randomUUID()}`, channelId: randomUUID(), projectId: manifest.projectId, ...identity, gitCommit: snapshot.gitCommit, rendererVersion: RENDERER_VERSION, dependencyDigest: hashBytes('unbuilt'), status: 'ready', diagnostics: [], createdAt: new Date().toISOString() };
   try {
    const prepared = await prepareRenderInputs(reader, selection, theme, tokenCache);
    record.dependencyDigest = prepared.dependencyDigest;
    if (prepared.emptySketch) record.emptySketch = true;
    const lookupKey = JSON.stringify([key, RENDERER_VERSION, prepared.dependencyDigest]);
    const old = readyByRevision.get(lookupKey);
    if (old) {
     try {
      const [previous, existingOutput] = await Promise.all([getRender(old.renderId), getOutput(old.renderId)]);
      await access(path.join(existingOutput.root, existingOutput.entryFile));
      return record.emptySketch ? { ...previous, emptySketch: true } : previous;
     } catch {
      if (readyByRevision.get(lookupKey) === old) readyByRevision.delete(lookupKey);
     }
    }
    const reusable = readyByBuild.get(buildReuseKey(record));
    let output: BuiltOutput | undefined;
    if (reusable) {
     try {
      const existingOutput = await getOutput(reusable.renderId);
      output = await cloneBuiltOutput(options.stateDir, await getRender(reusable.renderId), existingOutput, record);
     } catch {
      output = undefined;
     }
    }
    if (!output) {
     let designSystemRoot: string | undefined;
     try { designSystemRoot = await workspace.resolveDesignSystemRoot?.(input.workingCopyId); }
     catch (error) { if (!(error instanceof DesignError && error.code === 'missing_design_system' && reader.record.available)) throw error; }
     output = await buildPreview({ ...prepared, record, artboard, stateDir: options.stateDir, controlOrigin: origins.controlOrigin, ...(designSystemRoot ? { designSystemRoot } : {}) }, (params) => vitePool.build(params));
    }
    record.previewUrl = `${origins.previewOrigin}/renders/${record.renderId}/${output.entryFile}`;
    record.diagnostics = [...stateWarnings, ...snapshot.coverage.warnings, ...prepared.diagnostics, ...output.diagnostics];
    await save(record, output); return record;
   } catch (error) {
    const diagnostic: Diagnostic = { code: error instanceof DesignError ? error.code : 'build_failed', message: error instanceof DesignError ? error.message : 'Controlled preview build failed. Check the entrypoint and supported imports.', severity: 'error' };
    const previous = latest.get(frameKey(record));
    if (previous) return { ...await getRender(previous.renderId), status: 'stale', requestedRevision: revision, previousRenderId: previous.renderId, diagnostics: [...previous.diagnostics, diagnostic, { code: 'stale_preview', severity: 'warning', message: 'The last successful preview is shown; it does not represent the requested revision.' }] };
    const failed = { ...record, status: 'failed' as const, diagnostics: [diagnostic] }; await save(failed); return failed;
   }
  };
  const promise = job(); pending.set(key, promise);
  try { return await promise; } finally { pending.delete(key); }
 };
 const cacheableInspection = (record: RenderRecord): boolean =>
  record.status === 'ready' && !record.diagnostics.some((entry) => entry.code === 'scripted_replay_uncontrolled');
 const inspectRender = async (record: RenderRecord, requested?: { x: number; y: number }): Promise<DomInspection> => {
  const scroll = requested && (requested.x || requested.y) ? requested : undefined;
  const key = scroll ? JSON.stringify([record.renderId, scroll.x, scroll.y]) : record.renderId;
  const cacheable = cacheableInspection(record);
  if (cacheable) {
   const cached = inspectCache.get(key);
   if (cached) {
    inspectCache.delete(key);
    inspectCache.set(key, cached);
    return cached;
   }
  }
  const inflight = pendingInspections.get(key);
  if (inflight) return inflight;
  if (closing) throw new DesignError('service_unavailable', 'Renderer is closed');
  const task = browser.inspect(record, scroll).then((result) => {
   if (cacheable) {
    inspectCache.delete(key);
    inspectCache.set(key, result);
    while (inspectCache.size > INSPECT_CACHE_LIMIT) {
     const oldest = inspectCache.keys().next().value;
     if (oldest === undefined) break;
     inspectCache.delete(oldest);
    }
   }
   return result;
  }).finally(() => {
   if (pendingInspections.get(key) === task) pendingInspections.delete(key);
  });
  pendingInspections.set(key, task);
  return task;
 };
 const filterInspection = (result: DomInspection, input: { nodeId?: string; instanceId?: string }): DomInspection => ({
  ...result,
  nodes: result.nodes
   .filter((node) => (input.nodeId === undefined || node.nodeId === input.nodeId) && (input.instanceId === undefined || node.instanceId === input.instanceId))
   .map((node) => ({
    ...node,
    rect: { ...node.rect },
    tokens: [...node.tokens],
    ...(node.source ? { source: { ...node.source } } : {}),
   })),
  warnings: result.warnings.map((warning) => ({ ...warning })),
 });
 const capture = createCapture({ render, getRender, browser, resources, annotationProvider: () => annotationProvider, maximumPixels: budget?.pixels,
  async onRegionReplay(record, replay) {
   if (!cacheableInspection(record) || inspectCache.has(record.renderId) || pendingInspections.has(record.renderId)) return;
   remember(inspectCache, record.renderId, await browser.inspectPage(record, replay), INSPECT_CACHE_LIMIT);
  },
 });
 const handlePreview = previewHandler({ origin: () => origins.previewOrigin, controlOrigin: () => origins.controlOrigin, getOutput, getRender, cache: previewCache });
 return {
  warmBuildWorker() { vitePool.warm(); },
  render: (input) => run(() => render(input)), getRender: (id) => run(() => getRender(id)), handlePreview,
  setAnnotationProvider(provider) { assertOpen(); annotationProvider = provider; },
  setOrigins(next) {
   assertOpen();
   validateOrigins(next, options.mode ?? 'local', options.allowPrivateHttp);
   origins = next;
  },
  inspectDom: (input) => run(async () => {
   const record = await getRender(input.renderId);
   const inspection = await inspectRender(record, input.scroll);
   return filterInspection(inspection, input);
  }),
  captureArtboard: (input, overlay) => run(() => capture.artboard(input, undefined, overlay)), captureRegion: (input, internal) => run(() => capture.region(input, internal)),
  registerSelection(input) { assertOpen(); return capture.registerSelection(input); },
  getCapture: (id) => run(() => resources.getCapture(id)), readResource: (id) => run(() => resources.read(id)), getResource: (id) => run(() => resources.read(id)),
  sourceResource: (input) => run(() => resources.source(input)),
  exportProject: (input) => run(async () => {
   if (input.annotations && !annotationProvider) throw new DesignError('capture_unavailable', 'Annotation provider is unavailable');
   const annotations = input.annotations && annotationProvider ? await annotationProvider(input.workingCopyId) : undefined;
   return exportProject(input, { budget, workspace, render, annotations, captureArtboard: (request) => capture.artboard(request, annotations), readResource: (id) => resources.read(id), getOutput, persistResource: (bytes, mimeType, name) => resources.persist(bytes, mimeType, name) });
  }),
  invalidate: (input) => run(async () => {
   for (const [key, record] of latest) if (record.workingCopyId === input.workingCopyId && input.artboardIds.includes(record.artboardId) && record.contentRevision !== input.contentRevision) latest.set(key, { ...record, requestedRevision: input.contentRevision });
  }),
  close() {
   if (!closePromise) {
    closing = true;
    closePromise = (async () => {
     await Promise.allSettled([...active]);
     inspectCache.clear();
     pendingInspections.clear();
     tokenCache.clear();
     previewCache.close();
     records.clear(); outputs.clear(); latest.clear(); readyByBuild.clear(); readyByRevision.clear();
     await Promise.all([browser.close(), vitePool.close()]);
    })();
   }
   return closePromise;
  },
 };
}
