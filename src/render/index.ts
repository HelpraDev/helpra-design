import { validateOrigins } from '../contracts/origins.js';
import { randomUUID } from 'node:crypto';
import { access, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DesignError, type Diagnostic } from '../contracts/common.js';
import { renderRecordSchema, renderRequestSchema, type AnnotationProvider, type DomInspection, type RenderRecord, type RenderRequest } from '../contracts/render.js';
import { FileCache } from '../project/file-cache.js';
import { isEmptySketch } from '../project/artboard-source.js';
import { screenRecipePath } from '../project/screen-definitions.js';
import { hashBytes, isMissing } from '../project/paths.js';
import { WorkBudget } from '../shared/work-budget.js';
import { SharedWork } from '../shared/shared-work.js';
import { untilAborted } from '../shared/until-aborted.js';
import { VitePool } from './vite-pool.js';
import { buildPreview } from './build.js';
import type { BuiltOutput } from './build.types.js';
import { RENDERER_VERSION } from './module-policy.constants.js';
import { prepareRenderInputs, readRenderSelection, RenderTokenCache, withRenderReader } from './inputs.js';
import { createCapture } from './capture.js';
import { previewHandler } from './preview.js';
import { createReplayOutput } from './replay-output.js';
import { assertOutputExists, cloneBuiltOutput, loadVerifiedPreviewOutput, saveOutputManifest } from './preview-output-store.js';
import { ReplayBrowser } from './replay.js';
import { ResourceStore } from './resources.js';
import { RenderHistory } from './render-history.js';
import { PreviewCache } from './preview-cache.js';
import { previewBuildsRoot, renderPreviewMember } from './preview-build-paths.js';
import { retireUnusedPreviewOutputs } from './preview-output-generation.js';
import { withQuarantineEntry } from './preview-quarantine-lock.js';
import { currentPreviewTopology } from './preview-cache-record.js';
import { frameKey, readyRenderKeys, renderIdPattern, renderKey } from './render-keys.js';
import type { RendererOptions, LocalRendererService } from './renderer.types.js';

export type { RendererOptions, LocalRendererService } from './renderer.types.js';

export const MAX_ACTIVE_RENDERS = 4;
const MAX_QUEUED_RENDERS = 24;

function remember<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
 map.delete(key);
 map.set(key, value);
 const oldest = map.keys().next();
 if (map.size > limit && !oldest.done) map.delete(oldest.value);
}

export function createRendererService(options: RendererOptions): LocalRendererService {
 const { workspace } = options;
 const budget = options.mode !== 'local' && options.mode !== undefined ? { pixels: 16_777_216, exportTargets: 10, exportBytes: 64 * 1024 * 1024 } : undefined;
 const INSPECT_CACHE_LIMIT = 64;
 const history = new RenderHistory(options.stateDir);
 const renderBudget = new WorkBudget(MAX_QUEUED_RENDERS, MAX_ACTIVE_RENDERS);
 const records = new Map<string, RenderRecord>();
 const outputs = new Map<string, BuiltOutput>();
 const vitePool = new VitePool();
 const builds = new PreviewCache({
  releaseIdleBuildWorkers: () => vitePool.releaseIdle(),
  stateDir: options.stateDir,
  isRegistered: (id, project) => !workspace.findWorkingCopy || workspace.findWorkingCopy(id)?.projectId === project,
  persistedPins: options.readPreviewPins,
  recoverGenerations: (build, id) => retireUnusedPreviewOutputs(path.dirname(build), id, () => outputs.get(id)?.root),
  selectCurrent: signal => currentPreviewTopology(options, signal),
  async evicted(ids) {
   for (const id of ids) outputs.delete(id);
   await history.forgetBuilds(ids);
  },
 });
 const unsubscribeTopology = workspace.onChange(({ type }) => {
  if (type === 'project-changed' || type === 'preview-invalidated' || type === 'workflow-changed') builds.topologyChanged();
 });
 const pinnedRequests = new SharedWork<RenderRecord>();
 const pending = new SharedWork<RenderRecord>({ drainOnCancel: true });
 const inspectCache = new Map<string, DomInspection>();
 const pendingInspections = new Map<string, Promise<DomInspection>>();
 const browser = new ReplayBrowser(options.replayGrant, options.launchReplay, builds, (record, signal) => prepareReplay(record, signal));
 const tokenCache = new RenderTokenCache();
 const previewCache = new FileCache();
 const resources = new ResourceStore(options.stateDir);
 let origins = { controlOrigin: options.controlOrigin ?? 'http://127.0.0.1:0', previewOrigin: options.previewOrigin ?? 'http://127.0.0.1:0' };
 let closing = false;
 let closePromise: Promise<void> | undefined;
 const active = new Set<Promise<unknown>>();
 const assertOpen = (): void => { if (closing) throw new DesignError('service_unavailable', 'Renderer is closed'); };
 const track = <T>(task: Promise<T>): Promise<T> => {
  active.add(task);
  void task.then(() => { active.delete(task); }, () => { active.delete(task); });
  return task;
 };
 const run = <T>(operation: () => Promise<T>): Promise<T> => {
  if (closing) return Promise.reject(new DesignError('service_unavailable', 'Renderer is closed'));
  return track(Promise.resolve().then(operation));
 };
 let annotationProvider: AnnotationProvider | undefined;
 const renderMetadata = (id: string, output = false): string => path.join(options.stateDir, 'renders', id + (output ? '.output.json' : '.json'));
 const readRender = async (id: string): Promise<RenderRecord> => {
  if (!renderIdPattern.test(id)) throw new DesignError('render_not_found', 'Render unavailable');
  let record = records.get(id);
  if (!record) {
   try {
    record = renderRecordSchema.parse(JSON.parse(await readFile(renderMetadata(id), 'utf8')) as unknown);
    if (record.renderId !== id) throw new Error('Render ID differs from its filename');
    remember(records, id, record, 512);
   } catch { throw new DesignError('render_not_found', 'Render unavailable'); }
  }
  if (!renderPreviewMember(record)) throw new DesignError('render_not_found', 'Persisted preview path is invalid');
  return record;
 };
 const withPreviewUrl = (record: RenderRecord, member: string): RenderRecord =>
  ({ ...record, previewUrl: `${origins.previewOrigin}/renders/${record.renderId}/${member}` });
 const getOutput = async (id: string): Promise<BuiltOutput> => {
  const record = await readRender(id);
  const load = () => loadVerifiedPreviewOutput(options.stateDir, record);
  try {
   // A reader can verify the selected generation while replay publishes its replacement.
   return await builds.use(id, () => load().catch(async (error: unknown) => {
    if (!(error instanceof DesignError) || error.code !== 'symlink_escape') throw error;
    // The pointer may have been replaced between opening it and checking its inode.
    return withQuarantineEntry(await previewBuildsRoot(options.stateDir), id, load);
   }));
  } catch { throw new DesignError('render_not_found', 'Rendered output metadata is missing or corrupt'); }
 };
 const getRender = async (id: string): Promise<RenderRecord> => {
  const record = await readRender(id);
  return record.status === 'ready' ? withPreviewUrl(record, (await getOutput(id)).entryFile) : { ...record };
 };
 const ensureOutput = async (id: string) => {
  const output = await getOutput(id);
  if (!(await lstat(path.join(output.root, output.entryFile))).isFile()) throw new DesignError('render_not_found', 'Preview entry is unavailable');
 };
 const prepareReplay = createReplayOutput({
  renderer: options, controlOrigin: () => origins.controlOrigin, tokenCache, vitePool, getOutput,
  hold: id => builds.hold(id), afterReaders: (id, retire) => builds.afterReaders(id, retire),
  async rebuilt(id, output) {
   remember(outputs, id, output, 128);
   await builds.markUsed(id);
   builds.built();
  },
 });
 const reuse = async <T>(kind: 'frame' | 'revision' | 'build', key: string, apply: (record: RenderRecord, output: BuiltOutput) => Promise<T | undefined>, signal?: AbortSignal): Promise<T | undefined> => {
  for (const id of history.candidates(kind, key)) {
   signal?.throwIfAborted();
   const release = builds.hold(id);
   if (!release) continue;
   let recordExists = false;
   try {
    await access(renderMetadata(id));
    recordExists = true;
    const record = await readRender(id);
    if (record.status !== 'ready' || readyRenderKeys(record)[kind] !== key) continue;
    const output = await loadVerifiedPreviewOutput(options.stateDir, record).then(async output => {
     await assertOutputExists(output, signal);
     return output;
    }).catch((error: unknown) => {
     signal?.throwIfAborted();
     if (!isMissing(error) && !(error instanceof DesignError) && !(error instanceof SyntaxError)) throw error;
    });
    if (!output) { outputs.delete(id); await history.forgetBuilds([id]); continue; }
    const result = await apply(withPreviewUrl(record, output.entryFile), output);
    if (result !== undefined) { await builds.markUsed(id); return result; }
   } catch (error) {
    signal?.throwIfAborted();
    if (isMissing(error)) {
     records.delete(id);
     outputs.delete(id);
     await history.discard(id, recordExists);
    }
   } finally { release(); }
  }
 };
 const save = async (record: RenderRecord, output?: BuiltOutput): Promise<void> => {
  await mkdir(path.join(options.stateDir, 'renders'), { recursive: true });
  if (output) {
   await saveOutputManifest(options.stateDir, record, output);
  }
  const target = renderMetadata(record.renderId);
  const temporary = target + `.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(record)); await rename(temporary, target);
  if (output) remember(outputs, record.renderId, output, 128);
  remember(records, record.renderId, record, 512);
  await history.save(record);
 };
 const selectRender = async (input: RenderRequest, signal?: AbortSignal) => {
  const revision = input.contentRevision ?? (options.mode === 'server' ? await options.publishedRevision?.(input.workingCopyId) : undefined) ?? (await workspace.revision(input.workingCopyId)).contentRevision;
  signal?.throwIfAborted();
  const location = await options.selectionLocation?.(input.workingCopyId, input.artboardId, revision);
  signal?.throwIfAborted();
  const reader = await workspace.openSnapshot(input.workingCopyId, revision, {
   requireSaved: options.mode === 'server' && Boolean(options.selectionLocation),
   allowLiveOnCheckpointLimit: options.mode !== 'server',
   lease: options.mode !== 'server',
   signal,
   // The external renderer shares the filesystem pool with interactive reads.
   ...(options.mode === 'external' ? { snapshotIoConcurrency: 2 } : {}),
  });
  signal?.throwIfAborted();
  const selection = await withRenderReader(reader, signal, verified => readRenderSelection(verified, input.artboardId, location));
  const registered = workspace.findWorkingCopy
   ? workspace.findWorkingCopy(input.workingCopyId)
   : (await workspace.listWorkingCopies()).find((entry) => entry.workingCopyId === input.workingCopyId);
  if (!registered || registered.projectId !== selection.manifest.projectId) throw new DesignError('source_conflict', 'Saved manifest differs from the registered project');
  const current = !input.contentRevision || Boolean(location || options.isCurrentSelection?.(input.workingCopyId, input.artboardId, revision));
  return { revision, reader, selection, current };
 };

 const renderVerified = async (input: RenderRequest, signal?: AbortSignal): Promise<RenderRecord> => {
  // A cancelled waiter can leave immediately. The budget follows the actual read,
  // including filesystem calls that finish after their signal is aborted.
  const verifiedAt = Date.now();
  const { revision, reader, selection, current } = await selectRender(input, signal);
  signal?.throwIfAborted();
  const { manifest, artboard } = selection;
  const snapshot = reader.record;
  const theme = input.theme ?? artboard.theme, scenario = input.scenario ?? artboard.scenario.id, viewport = input.viewport ?? artboard.viewport;
  const identity = { workingCopyId: input.workingCopyId, artboardId: input.artboardId, contentRevision: revision, theme, scenario, viewport,
   ...(reader.visibilityVersion !== undefined ? { visibilityVersion: reader.visibilityVersion } : {}) };
  const preferred = current && theme === artboard.theme && scenario === artboard.scenario.id &&
   viewport.width === artboard.viewport.width && viewport.height === artboard.viewport.height;
  const artboardKey = JSON.stringify([manifest.projectId, input.workingCopyId, input.artboardId]);
  const key = renderKey(identity);
  const job = async (buildSignal: AbortSignal): Promise<RenderRecord> => {
   const record: RenderRecord = { renderId: `render-${randomUUID()}`, channelId: randomUUID(), projectId: manifest.projectId, ...identity, gitCommit: snapshot.gitCommit, rendererVersion: RENDERER_VERSION, dependencyDigest: hashBytes('unbuilt'), status: 'ready', diagnostics: [], createdAt: new Date().toISOString() };
   if (!snapshot.available) record.snapshotDeferred = true;
   const release = builds.hold(record.renderId);
   if (!release) throw new DesignError('build_failed', 'Preview build identity is unavailable');
   let output: BuiltOutput | undefined;
   let building = false;
   let saving = false;
   try {
    await history.prepare();
    buildSignal.throwIfAborted();
    const prepared = await withRenderReader(reader, buildSignal, verified => prepareRenderInputs(verified, selection, theme, tokenCache));
    buildSignal.throwIfAborted();
    record.dependencyDigest = prepared.dependencyDigest;
    // Only the local editor needs source membership. Keep paths out of persisted and shared records.
    const localInputs = options.mode === 'local' ? { dependencyPaths: prepared.dependencies } : {};
    if (prepared.emptySketch) record.emptySketch = true;
    const keys = readyRenderKeys(record);
    const previous = await reuse('revision', keys.revision, async cached => {
     // Once the checkpoint is saved, the original preview still represents the same verified source.
     // A preview that now lacks its checkpoint must carry the deferral needed by review actions.
     return record.snapshotDeferred && !cached.snapshotDeferred ? undefined : cached;
    }, buildSignal);
    buildSignal.throwIfAborted();
    if (previous) {
     if (preferred) await builds.markCurrent(artboardKey, previous.renderId, verifiedAt);
     return { ...previous, ...localInputs, ...(record.emptySketch && { emptySketch: true }) };
    }
    building = true;
    output = await reuse('build', keys.build, (previous, built) => cloneBuiltOutput(options.stateDir, previous, built, record, buildSignal), buildSignal);
    if (!output) {
     let designSystemRoot: string | undefined;
     try { designSystemRoot = await workspace.resolveDesignSystemRoot?.(input.workingCopyId); }
     catch (error) { if (!(error instanceof DesignError && error.code === 'missing_design_system' && reader.record.available)) throw error; }
     output = await buildPreview({ ...prepared, record, artboard, stateDir: options.stateDir, controlOrigin: origins.controlOrigin, ...(designSystemRoot ? { designSystemRoot } : {}) }, (params) => vitePool.build(params, buildSignal), buildSignal);
    }
    record.previewUrl = `${origins.previewOrigin}/renders/${record.renderId}/${output.entryFile}`;
    record.diagnostics = [...history.warnings(), ...snapshot.coverage.warnings, ...prepared.diagnostics, ...output.diagnostics];
    buildSignal.throwIfAborted();
    saving = true;
    await save(record, output);
    await builds.markUsed(record.renderId);
    if (preferred) await builds.markCurrent(artboardKey, record.renderId, verifiedAt);
    return { ...record, ...localInputs };
   } catch (error) {
    if (buildSignal.aborted) {
     if (output && !saving) await rm(path.dirname(output.root), { recursive: true, force: true });
     buildSignal.throwIfAborted();
    }
    const diagnostic: Diagnostic = { code: error instanceof DesignError ? error.code : 'build_failed', message: error instanceof DesignError ? error.message : 'Controlled preview build failed. Check the entrypoint and supported imports.', severity: 'error' };
    await history.finishImport();
    const previous = await reuse('frame', frameKey(record), async record => record, buildSignal);
    buildSignal.throwIfAborted();
    if (previous) return { ...previous, status: 'stale', requestedRevision: revision, previousRenderId: previous.renderId, diagnostics: [...previous.diagnostics, diagnostic, { code: 'stale_preview', severity: 'warning', message: 'The last successful preview is shown; it does not represent the requested revision.' }] };
    const failed = { ...record, status: 'failed' as const, diagnostics: [diagnostic] }; await save(failed); return failed;
   } finally {
    release();
    if (building) builds.built();
   }
  };
  return pending.run(key, buildSignal => track(job(buildSignal)), signal);
 };
 const render = (raw: RenderRequest, signal?: AbortSignal): Promise<RenderRecord> => {
  const input = renderRequestSchema.parse(raw);
  const execute = (requestSignal?: AbortSignal) =>
   track(renderBudget.run(() => renderVerified(input, requestSignal), undefined, requestSignal));
  // An unpinned request still has to resolve the current revision. External
  // readers must also independently resolve the working copy's current visibility.
  if (!input.contentRevision || options.mode === 'external') return untilAborted(execute(signal), signal);
  return pinnedRequests.run(JSON.stringify(input), execute, signal);
 };
 const cacheableInspection = (record: RenderRecord): boolean =>
  record.status === 'ready' && !record.diagnostics.some((entry) => entry.code === 'scripted_replay_uncontrolled');
 const inspectionKey = (renderId: string, scroll?: { x: number; y: number }) =>
  scroll && (scroll.x || scroll.y) ? JSON.stringify([renderId, scroll.x, scroll.y]) : renderId;
 const inspectRender = async (record: RenderRecord, requested?: { x: number; y: number }, signal?: AbortSignal): Promise<DomInspection> => {
  signal?.throwIfAborted();
  const scroll = requested && (requested.x || requested.y) ? requested : undefined;
  const key = inspectionKey(record.renderId, scroll);
  const cacheable = cacheableInspection(record);
  if (cacheable) {
   const cached = inspectCache.get(key);
   if (cached) {
    inspectCache.delete(key);
    inspectCache.set(key, cached);
    return cached;
   }
  }
  const inflight = signal ? undefined : pendingInspections.get(key);
  if (inflight) return inflight;
  if (closing) throw new DesignError('service_unavailable', 'Renderer is closed');
  const replay = () => browser.inspect(record, scroll, signal).then(result => {
   if (cacheable) remember(inspectCache, key, result, INSPECT_CACHE_LIMIT);
   return result;
  });
  // A request with a deadline owns its replay, so another caller cannot
  // lose its geometry on disconnect.
  if (signal) return replay();
  const task = replay().finally(() => {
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
 const capture = createCapture({ render, getRender, browser, resources, builds, annotationProvider: () => annotationProvider, maximumPixels: budget?.pixels,
  async onRegionReplay(record, replay) {
   if (!cacheableInspection(record) || inspectCache.has(record.renderId) || pendingInspections.has(record.renderId)) return;
   const inspection = await browser.inspectPage(record, replay);
   replay.signal.throwIfAborted();
   remember(inspectCache, record.renderId, inspection, INSPECT_CACHE_LIMIT);
  },
 });
 const servePreview = previewHandler({ origin: () => origins.previewOrigin, controlOrigin: () => origins.controlOrigin, getOutput, getRender: readRender, cache: previewCache, builds,
  forgetOutput(id, root) {
   if (outputs.get(id)?.root === root) outputs.delete(id);
  },
 });
 const inspectDom: LocalRendererService['inspectDom'] = (input, signal) => run(async () =>
  filterInspection(await inspectRender(await getRender(input.renderId), input.scroll, signal), input));
 return {
  render: (input, signal) => run(() => render(input, signal)), getRender: (id) => run(() => getRender(id)),
  verifySavedRender: (record, { emptyArtboards = [], signal } = {}) => run(async () => {
   const { workingCopyId, artboardId, contentRevision, theme, dependencyDigest } = record;
   signal?.throwIfAborted();
   const requireSaved = options.mode === 'server' || !record.snapshotDeferred;
   const snapshot = await workspace.openSnapshot(workingCopyId, contentRevision, { requireSaved, lease: options.mode !== 'server', signal });
   await withRenderReader(snapshot, signal, async reader => {
    for (const id of new Set([artboardId, ...emptyArtboards])) {
     signal?.throwIfAborted();
     const location = await options.selectionLocation?.(workingCopyId, id, contentRevision);
     const selection = await readRenderSelection(reader, id, location);
     if (emptyArtboards.includes(id)) {
      const entry = selection.artboard.entrypoint;
      if (entry.kind !== 'html' || !isEmptySketch(reader, entry.path)) {
       throw new DesignError('validation_stale', 'A drawing layer without a render must be an empty sketch');
      }
      await reader.readBytes(entry.path);
      await reader.readBytes(screenRecipePath(entry.path));
     }
     const prepared = id === artboardId ? await prepareRenderInputs(reader, selection, theme, tokenCache) : undefined;
     if (selection.manifest.projectId !== record.projectId || prepared && prepared.dependencyDigest !== dependencyDigest) {
      throw new DesignError('snapshot_unavailable', 'Saved inputs do not match the observed render');
     }
    }
   });
  }),
  prepareCommentGeometry: (input, signal) => run(async () => {
   const record = await getRender(input.renderId);
   if (cacheableInspection(record)) await inspectRender(record, input.scroll, signal);
  }),
  inspectCommentGeometry: inspectDom,
  updateDisplayLease: (input, subject, credential) => run(() => builds.use(input.renderId, async () => {
   const record = await getRender(input.renderId);
   if (record.status !== 'ready' || record.workingCopyId !== input.workingCopyId) throw new DesignError('render_not_found', 'Preview is unavailable');
   if (!input.release) await ensureOutput(input.renderId).catch(() => {
    throw new DesignError('render_not_found', 'Preview is unavailable');
   });
   await builds.displayLease(input.renderId, input.leaseId, !input.release, subject, credential);
  })),
  handlePreview: (request, response, scope) => options.mode === 'external' && !scope
   ? Promise.resolve(false) : servePreview(request, response, scope),
  startPreviewCache() { builds.start(); },
  pinPreview(id, ttlMs) { builds.pinFor(id, ttlMs); },
  beginReplayShutdown() { builds.stop(); browser.beginShutdown(); },
  setAnnotationProvider(provider) { assertOpen(); annotationProvider = provider; },
  setOrigins(next) {
   assertOpen();
   validateOrigins(next, options.mode ?? 'local', options.allowPrivateHttp);
   origins = next;
  },
  inspectDom,
  captureArtboard: (input, overlay) => run(() => capture.artboard(input, undefined, overlay)), captureRegion: (input, internal) => run(() => capture.region(input, internal)),
  registerSelection(input) { assertOpen(); return capture.registerSelection(input); },
  getCapture: (id) => run(() => resources.getCapture(id)), readResource: (id) => run(() => resources.read(id)), getResource: (id) => run(() => resources.read(id)),
  sourceResource: (input) => run(() => resources.source(input)),
  exportProject: (input) => run(async () => {
   if (input.annotations && !annotationProvider) throw new DesignError('capture_unavailable', 'Annotation provider is unavailable');
   const annotations = input.annotations && annotationProvider ? await annotationProvider(input.workingCopyId) : undefined;
   const { exportProject } = await import('./export.js');
   const leases: Array<() => void> = [];
   try {
    return await exportProject(input, { external: options.mode === 'external', budget, workspace, render, annotations,
     captureArtboard: request => capture.artboard(request, annotations), readResource: id => resources.read(id),
     getOutput(id) {
      const release = builds.hold(id);
      if (!release) throw new DesignError('render_not_found', 'Rendered preview is unavailable');
      leases.push(release);
      return getOutput(id);
     },
     persistResource: (bytes, mimeType, name) => resources.persist(bytes, mimeType, name),
    });
   } finally { for (const release of leases) release(); }
  }),
  // Render identity includes the revision and verified dependency digest. Source
  // events do not mutate immutable render history.
  invalidate: () => run(() => Promise.resolve()),
  close() {
   if (!closePromise) {
    closing = true;
    unsubscribeTopology();
    builds.stop();
    browser.beginShutdown();
    closePromise = (async () => {
     while (active.size) await Promise.allSettled(active);
     inspectCache.clear();
     pendingInspections.clear();
     tokenCache.clear();
     previewCache.close();
     records.clear(); outputs.clear();
     try { await builds.close(); }
     finally { await Promise.all([browser.close(), vitePool.close(), history.close()]); }
    })();
   }
   return closePromise;
  },
 };
}
