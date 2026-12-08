import { acquireRendererState } from '../../render/preview-owner.js';
import { recordSystemUiDependency } from './integrations/system-ui-dependency.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type { ExternalOrigins } from '../../contracts/external.js';
import { createLocalGuide } from '../../guide/bundle.js';
import { createWorkspaceService } from '../../project/workspace.js';
import { createRendererService } from '../../render/index.js';
import type { ReplayChromium } from '../../render/replay-chromium.js';
import { SystemArtifacts } from '../../render/system-artifacts.js';
import { systemPreviewHandler } from '../../render/system-preview.js';
import { createReviewService } from '../../review/index.js';
import { SourceExportManager } from '../../source-export/manager.js';
import { createDesignService } from '../../system/index.js';
import { InFlightTasks } from '../lifecycle.js';
import { createMutationGate } from '../mutation-gate.js';
import type { OperationHandlers } from '../operations.js';
import { annotationProvider } from '../usecases.js';
import { ApprovalComments } from '../agent/approval-comment.js';
import { WorkBudget } from '../work-budget.js';
import { ExternalAdmin } from './admin-http.js';
import { BridgeAccess } from './bridge/access.js';
import { ExternalBridgeHttp } from './bridge/http.js';
import { BridgeDispatch } from './bridge/dispatch.js';
import { BridgeStreams } from './bridge/stream.js';
import { ExternalEditorHttp } from './editor-http.js';
import { ExternalEditorEvents } from './editor-events.js';
import { ExternalGrants } from './grants.js';
import { ExternalGitSync } from './git/service.js';
import { ExternalMcp } from './mcp-http.js';
import { ExternalOperations } from './operations.js';
import { unavailableTarget } from './policy.js';
import { PreviewGrants } from './preview-grants.js';
import { ensurePrivateDirectory } from './private-storage.js';
import { ProjectPurgeConfirmation } from './project-purge.js';
import { ResourceOwners } from './resource-owner.js';
import { Revocation } from './revocation.js';
import { secretDigest } from './sessions.js';
import { ExternalSourceExports } from './source-export.js';
import type { ExternalStore } from './store.js';
import { ExternalSubjects, type BearerIssuer, type Subject } from './subjects.js';
import { recoverManagedSystemCreations } from './system-create.js';
import { WriteFence } from './write-fence.js';
import { ExternalWorkflow } from './workflow/service.js';
import { ExternalApprovalComments } from './workflow/approval-comment.js';
import type { ApplicationUpdates } from '../application-update.js';

export async function createExternalEditor(options: {
  origins: ExternalOrigins; store: ExternalStore; stateDir: string; issuer?: BearerIssuer;
  launchReplay?(): Promise<ReplayChromium>;
  updates?: ApplicationUpdates;
}) {
  const { store, origins: { controlOrigin, previewOrigin } } = options;
  const workspacePath = path.join(options.stateDir, 'workspace');
  const spoolPath = path.join(options.stateDir, 'source-exports');
  await ensurePrivateDirectory(workspacePath);
  await ensurePrivateDirectory(spoolPath);
  const [stateDir, spoolDir] = await Promise.all([realpath(workspacePath), realpath(spoolPath)]);
  const workspace = await createWorkspaceService({ stateDir, managedRegistry: true });
  try { await recoverManagedSystemCreations(workspace, store); }
  catch (error) { await workspace.close(); throw error; }
  const guide = createLocalGuide();
  const design = createDesignService(workspace, { guide });
  const owners = new ResourceOwners(store, workspace);
  const subjects = new ExternalSubjects(store, controlOrigin, options.issuer);
  const grants = new ExternalGrants(store, subjects, owners);
  const rendererState = await acquireRendererState(stateDir, stateDir, 'external')
    .catch(async (error: unknown) => { await workspace.close(); throw error; });
  let renderer: ReturnType<typeof createRendererService> | undefined;
  try { return await initialize(); }
  catch (error) {
    try { await renderer?.close(); }
    finally { rendererState.release(); await workspace.close(); }
    throw error;
  }

  async function initialize() {
    const activeRenderer: ReturnType<typeof createRendererService> = renderer = createRendererService({ workspace, stateDir: rendererState.stateDir, controlOrigin, previewOrigin, mode: 'external',
      isCurrentSelection: (id, board, revision) => Boolean(workspace.selectionLocation(id, board, revision)),
      replayGrant: record => preview.captureUrl(record), readPreviewPins: () => grants.activePreviewIds(), launchReplay: options.launchReplay });
    const preview: PreviewGrants = new PreviewGrants(previewOrigin, grants, activeRenderer.pinPreview, store);
    const systemArtifacts = new SystemArtifacts(stateDir);
    const renderSystem = systemPreviewHandler({ artifacts: systemArtifacts, origin: () => previewOrigin, controlOrigin: () => controlOrigin });
    const hiddenArtboards = async (workingCopyId: string) => new Set((await store.workflow({ action: 'visibility', workingCopyId }))?.hidden
      .filter(row => row.entityKind === 'artboard').map(row => row.entityId));
    const review = createReviewService(workspace, {
      serialReads: true, allowRenderlessSketch: true, hiddenArtboards,
      selectionLocation: async (copy, board, revision) => workspace.selectionLocation(copy, board, revision),
      onReviewChanged: event => workspace.notifyReviewChanged(event),
      evidence: {
        captureRegion: input => activeRenderer.captureRegion(input), captureArtboard: input => activeRenderer.captureArtboard(input),
        getRender: id => activeRenderer.getRender(id), inspectDom: activeRenderer.inspectDom,
        inspectCommentGeometry: activeRenderer.inspectCommentGeometry, verifySavedRender: activeRenderer.verifySavedRender,
        getCapture: id => activeRenderer.getCapture(id), getValidation: (id, validationId) => design.getValidation(id, validationId),
        readResource: id => activeRenderer.readResource(id), currentRender: input => activeRenderer.render(input),
      },
    });
    const workflow = new ExternalWorkflow(store, workspace, review);
    workspace.setWorkflowView(workflow);
    activeRenderer.setAnnotationProvider(annotationProvider(review));
    workspace.setMutationGuard(createMutationGate(workspace, design, review));
    const unsubscribe = workspace.onChange(event => {
      if (event.type === 'preview-invalidated') void activeRenderer.invalidate(event).catch(() => undefined);
    });
    const writers = new WriteFence();
    const budget = new WorkBudget(24);
    const revocation = new Revocation();
    await store.bridge({ action: 'recover', now: Date.now() });
    const streams = new BridgeStreams(store, revocation);
    const access = new BridgeAccess({ origin: controlOrigin, store, subjects, owners, streams, writes: writers });
    const dispatch = new BridgeDispatch({ origin: controlOrigin, store, access, streams, review, renderer: activeRenderer, preview, workspace, writes: writers, budget, subjects, grants });
    const { instanceId } = await store.readInstance();
    const bridge = new ExternalBridgeHttp({ store, subjects, access, dispatch, streams, writes: writers, instanceId });
    const liveExports: { current?: ExternalSourceExports } = {};
    const exportManager = new SourceExportManager({ directory: spoolDir, quotaBytes: 2 * 1024 ** 3,
      updaterReserveBytes: 64 * 1024 ** 2, safetyFloorBytes: 64 * 1024 ** 2, safetyInodes: 2048 },
    workspace, review, new WorkBudget(1), [stateDir], () => liveExports.current?.activeIds() ?? new Set());
    const exports = new ExternalSourceExports(workspace, controlOrigin, store, grants, exportManager, revocation);
    liveExports.current = exports;
    let handlers: Promise<OperationHandlers> | undefined;
    const getHandlers = () => handlers ??= import('../operations.js').then(({ createOperationHandlers }) =>
      createOperationHandlers({ workspace, design, review, renderer: activeRenderer, systemArtifacts, previewOrigin: () => previewOrigin, mode: 'external',
        recordUiDependency: (id, required) => recordSystemUiDependency(store, workspace, id, required) }));
    const git = new ExternalGitSync(store, workspace, options.stateDir, true, task => writers.run(task));
    const events = new ExternalEditorEvents({ workspace, subjects, owners, revocation, streams, git });
    await git.sources.recoverPrepared();
    const operations = new ExternalOperations({ workspace, store, renderer: activeRenderer, review, owners, subjects, grants, preview,
      budget, getHandlers, writes: writers, exports, sources: git.sources, releaseSystemUi: id => git.dropLibrary(id), workflow });
    await operations.recoverPurges();
    const admin = new ExternalAdmin(store, subjects, writers);
    const purge = new ProjectPurgeConfirmation(store, subjects, owners, grants, writers);
    const resource = async (id: string, subject: Subject) => {
      const grant = await grants.resolve(id, subject, 'resource');
      const data = grant.resourceId.startsWith('review_image_') || grant.resourceId.startsWith('attachment_')
        ? await reviewResource(grant.resourceId, grant.workingCopyId) : await activeRenderer.readResource(grant.resourceId);
      await grants.check(grant);
      return data;
    };
    function reviewResource(id: string, copy: string | null) {
      const owner = copy && secretDigest(copy);
      if (!owner || !id.startsWith(`review_image_${owner}_`) && !id.startsWith(`attachment_resource_${owner}_`)) throw unavailableTarget();
      return review.readResource(id);
    }
    const mcp = new ExternalMcp({ subjects, owners, operations, revocation, guide, resource });
    const approvalComments = new ExternalApprovalComments({ comments: new ApprovalComments(workspace, review, activeRenderer),
      workflow, owners, subjects, preview, writes: writers });
    const http = new ExternalEditorHttp({ controlOrigin, previewOrigin, workspace, store, subjects, owners, operations, events,
      admin, mcp, resource, exports, purge, git, bridge, approvalComments, writes: writers, preview, updates: options.updates,
      updateDisplayLease: (input, subject) => preview.updateDisplayLease(input, subject, activeRenderer) });
    const tasks = new InFlightTasks();
    activeRenderer.startPreviewCache();
    return {
      workspace, git,
      accountPorts: { subjects, writes: writers, track: tasks.track.bind(tasks) },
      recheckCredentials: () => revocation.recheck(),
      control: (request: IncomingMessage, response: ServerResponse, target: string, pathname: string) =>
        tasks.track(() => http.handle(request, response, target, pathname)),
      preview: (request: IncomingMessage, response: ServerResponse) => tasks.track(() => preview.handle(request, response, activeRenderer, renderSystem, (source, oid, id, key) => git.uiAsset(source, oid, id, key))),
      revokeSession: (input: Parameters<ExternalStore['revokeSession']>[0]) => writers.run(() => store.revokeSession(input)),
      async close() {
        activeRenderer.beginReplayShutdown();
        streams.close();
        events.close();
        revocation.close();
        unsubscribe();
        try {
          await mcp.close();
          await tasks.drain();
          await writers.drain();
          await git.close();
          await review.drainOriginals();
          await exportManager.drain();
        } finally {
          try { await activeRenderer.close(); }
          finally { rendererState.release(); await workspace.close(); }
        }
      },
    };
  }
}
