import { randomUUID } from 'node:crypto';
import { DesignError } from '../contracts/common.js';
import type { RenderRecord } from '../contracts/render.js';
import { isMissing } from '../project/paths.js';
import { SharedWork } from '../shared/shared-work.js';
import { buildPreview } from './build.js';
import type { BuiltOutput } from './build.types.js';
import { prepareRenderInputs, readRenderSelection, withRenderReader, type RenderTokenCache } from './inputs.js';
import { RENDERER_VERSION } from './module-policy.constants.js';
import { assertOutputExists, saveReplayManifest } from './preview-output-store.js';
import { previewBuildsRoot, renderPreviewMember } from './preview-build-paths.js';
import { activatePreviewOutput, retireUnusedPreviewOutputs } from './preview-output-generation.js';
import type { RendererOptions } from './renderer.types.js';
import type { VitePool } from './vite-pool.js';

interface ReplayOutputPorts {
 renderer: RendererOptions;
 controlOrigin(): string;
 tokenCache: RenderTokenCache;
 vitePool: VitePool;
 getOutput(renderId: string): Promise<BuiltOutput>;
 rebuilt(id: string, output: BuiltOutput): Promise<void>;
 hold(id: string): (() => void) | undefined;
 afterReaders(id: string, retire: () => Promise<void>): void;
}

export function createReplayOutput(ports: ReplayOutputPorts) {
 const pending = new SharedWork<void>({ drainOnCancel: true });
 const { renderer, tokenCache, vitePool, getOutput, rebuilt } = ports;
 const ready = async (record: RenderRecord, signal: AbortSignal): Promise<boolean> => {
  try { await assertOutputExists(await getOutput(record.renderId), signal); return true; }
  catch (error) {
   signal.throwIfAborted();
   if (!isMissing(error) && !(error instanceof DesignError && error.code === 'render_not_found')) throw error;
   return false;
  }
 };
 return async (record: RenderRecord, signal: AbortSignal): Promise<void> => {
  if (await ready(record, signal)) return;
  await pending.run(record.renderId, async signal => {
   if (await ready(record, signal)) return;
   const unavailable = () => new DesignError('capture_unavailable', 'Saved inputs do not match the observed preview');
   if (record.rendererVersion !== RENDERER_VERSION) throw unavailable();
   const { workspace, stateDir } = renderer;
   const { workingCopyId, contentRevision, artboardId, theme } = record;
   const location = await renderer.selectionLocation?.(workingCopyId, artboardId, contentRevision);
   const snapshot = await workspace.openSnapshot(workingCopyId, contentRevision, { requireSaved: true, readOnly: true, signal });
   const { selection, prepared } = await withRenderReader(snapshot, signal, async reader => {
    const selection = await readRenderSelection(reader, artboardId, location);
    return { selection, prepared: await prepareRenderInputs(reader, selection, theme, tokenCache) };
   });
   const expectedEntry = selection.artboard.entrypoint.kind === 'html' ? selection.artboard.entrypoint.path : 'index.html';
   if (selection.manifest.projectId !== record.projectId || snapshot.record.contentRevision !== contentRevision ||
    (snapshot.visibilityVersion ?? 1) !== (record.visibilityVersion ?? 1) || record.dependencyDigest !== prepared.dependencyDigest ||
    renderPreviewMember(record) !== expectedEntry) throw unavailable();
   let designSystemRoot: string | undefined;
   try { designSystemRoot = await workspace.resolveDesignSystemRoot?.(workingCopyId); }
   catch (error) { if (!(error instanceof DesignError && error.code === 'missing_design_system' && snapshot.record.available)) throw error; }
   const builds = await previewBuildsRoot(stateDir, true);
   const stagingId = 'render-' + randomUUID();
   const releaseStaging = ports.hold(stagingId);
   if (!releaseStaging) throw unavailable();
   try {
    const output = await buildPreview({ ...prepared, record, artboard: selection.artboard, stateDir, stagingId,
     controlOrigin: ports.controlOrigin(), designSystemRoot }, params => vitePool.build(params, signal), signal);
    await assertOutputExists(output, signal);
    if (output.entryFile !== expectedEntry) throw unavailable();
    await saveReplayManifest(record, output);
    signal.throwIfAborted();
    const root = await activatePreviewOutput(builds, record.renderId, output.root);
    await rebuilt(record.renderId, { ...output, root });
    ports.afterReaders(record.renderId, async () => { await retireUnusedPreviewOutputs(builds, record.renderId, () => root); });
   } finally { releaseStaging(); }
  }, signal);
 };
}
