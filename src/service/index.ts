import path from 'node:path';
import { AgentDispatchService } from './agent/dispatch.js';
import { removeExpiredOrcaImages, type OrcaCommand } from './agent/orca.js';
import { RemoteAgentTokens } from './remote-agent-tokens.js';
import { RemoteSessions } from './remote-session.js';
import { assertManagedRegistry, validateRemote, type RemoteConfiguration } from './remote-config.js';
import { ReviewResourceLinks } from './review-resource-links.js';
import { PublicationPublisher } from '../publication/publish.js';
import { SystemArtifacts } from '../render/system-artifacts.js';
import { systemPreviewHandler } from '../render/system-preview.js';
import { createHmac, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createWorkspaceService } from '../project/index.js';
import { createDesignService } from '../system/index.js';
import { createReviewService } from '../review/index.js';
import { createRendererService } from '../render/index.js';
import { DesignError } from '../contracts/common.js';
import { createOperations } from './operations.js';
import { createControlHandler, sendJson } from './http.js';
import { assertOrigin, validateToken } from './security.js';
import { failure, statusFor } from './results.js';
import { createMutationGate } from './mutation-gate.js';
import { annotationProvider } from './usecases.js';
import { validateOrigins } from '../contracts/origins.js';
import type { ServerConfiguration } from './server-config.types.js';
import { createLocalGuide } from '../guide/bundle.js';
import { PublicationStore } from '../publication/store.js';
import { externalResult } from './remote-results.js';
import { drainingOperations, InFlightTasks } from './lifecycle.js';
import { realpath } from 'node:fs/promises';
import { SourceExportManager } from '../source-export/manager.js';
import { SourceExportTickets } from '../source-export/tickets.js';
import { validateSpool, type ExportSpaceConfig } from '../source-export/space.js';
import { WorkBudget } from './work-budget.js';
import { SourceExportDownloads } from '../source-export/downloads.js';

export interface ServiceOptions { stateDir: string; registryDir?: string; uiSessionsDir?: string; localBindHost?: '127.0.0.1' | '::1'; electronEmbed?: boolean; embedParentOrigin?: string; token?: string; agentToken?: string; publisherToken?: string; controlPort?: number; previewPort?: number; uiDir?: string; server?: ServerConfiguration; remote?: RemoteConfiguration; statelessMcp?: boolean; orcaCommand?: OrcaCommand; sourceExport?: ExportSpaceConfig; loopbackAutoAuth?: boolean }
function listen(server: Server, port: number, host = '127.0.0.1'): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      const address = server.address();
      if (!address || typeof address === 'string') { reject(new DesignError('service_unavailable', 'The local listener did not obtain a TCP port.')); return; }
      resolve(`http://${host === '::1' ? '[::1]' : '127.0.0.1'}:${address.port}`);
    });
  });
}
function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
}

export async function createService(options: ServiceOptions) {
  const mode = options.server ? 'server' : options.remote ? 'remote' : 'local';
  if (options.server && options.remote) throw new DesignError('invalid_input', 'Choose one server profile');
  if (options.remote) validateRemote(options.remote);
  if (options.embedParentOrigin) {
    const parent = URL.parse(options.embedParentOrigin);
    if (mode !== 'local' || !parent || parent.origin !== options.embedParentOrigin || !['http:', 'https:'].includes(parent.protocol)) {
      throw new DesignError('invalid_input', 'Expected an exact HTTP(S) embed parent origin in local mode');
    }
  }
  if (options.server) {
    validateOrigins(options.server, 'server');
  }
  if (mode !== 'local') {
    if (!options.token || !options.agentToken || !/^[A-Za-z0-9_-]{43,}$/.test(options.token) || !/^[A-Za-z0-9_-]{43,}$/.test(options.agentToken)) throw new DesignError('invalid_input', 'Server credentials are required');
  }
  const token = options.token ?? randomBytes(32).toString('base64url');
  const agentToken = options.agentToken ?? randomBytes(32).toString('base64url');
  validateToken(token); validateToken(agentToken);
  if (token === agentToken) throw new DesignError('invalid_input', 'Human and agent credentials must differ.');
  const publisherToken = options.publisherToken;
  if (publisherToken) validateToken(publisherToken);
  if (Boolean(publisherToken) !== Boolean(options.server?.publish)) throw new DesignError('invalid_input', 'Publication requires both protected credential and IPC configuration');
  if (publisherToken && (!/^[A-Za-z0-9_-]{43,}$/.test(publisherToken) || publisherToken === token || publisherToken === agentToken)) throw new DesignError('invalid_input', 'Publisher credential must be strong and distinct');
  const publisher = options.server?.publish && publisherToken ? new PublicationPublisher({ ...options.server.publish, gateway: { origin: options.server.publish.statusOrigin, controlOrigin: options.server.controlOrigin, publisherToken } }) : undefined;
  await publisher?.initialize();
  const workspace = await createWorkspaceService({
    stateDir: options.stateDir, registryDir: options.registryDir, uiSessionsDir: options.uiSessionsDir, sourceReadOnly: mode === 'server',
  });
  if (mode === 'local') await removeExpiredOrcaImages(workspace.stateDir);
  if (options.remote) {
    try { await assertManagedRegistry(workspace); } catch (error) { await workspace.close(); throw error; }
  }
  const publication = options.server ? new PublicationStore(options.server, workspace) : undefined;
  const readGuide = publication ? () => publication.guide() : createLocalGuide();
  const publishedRevision = publication ? async (workingCopyId: string) => (await publication.metadata(workingCopyId))[0]?.contentRevision : undefined;
  const design = createDesignService(workspace, { guide: readGuide, publishedRevision });
  const selectionLocation = (workingCopyId: string, artboardId: string, revision: string) => publication
    ? publication.selectionLocation(workingCopyId, artboardId, revision) : Promise.resolve(workspace.selectionLocation(workingCopyId, artboardId, revision));
  const renderer = createRendererService({ workspace, stateDir: options.stateDir, controlOrigin: '', previewOrigin: '', mode, allowPrivateHttp: options.remote?.allowPrivateHttp, publishedRevision, selectionLocation });
  const review = createReviewService(workspace, { selectionLocation, serialReads: mode !== 'local', requireCurrentSavedSnapshot: mode === 'server', allowRenderlessSketch: mode === 'local',
    onReviewChanged: (event) => workspace.notifyReviewChanged(event),
    currentProject: publication ? async (workingCopyId) => {
      const metadata = (await publication.metadata(workingCopyId))[0];
      const entry = (await workspace.listWorkingCopies()).find(item => item.workingCopyId === workingCopyId);
      if (!metadata || !entry) throw new DesignError('project_not_registered', 'Published catalog is not registered');
      return { projectId: entry.projectId, workingCopyId, rootPath: entry.rootPath,
        manifest: await workspace.readManifest(workingCopyId, metadata.contentRevision),
        contentRevision: metadata.contentRevision, diagnostics: [] };
    } : undefined, evidence: {
    captureRegion: input => renderer.captureRegion(input), captureArtboard: input => renderer.captureArtboard(input),
    getRender: async id => renderer.getRender(id), inspectDom: (input) => renderer.inspectDom(input),
    getCapture: (id) => renderer.getCapture(id), getValidation: (id, validationId) => design.getValidation(id, validationId),
    readResource: (id) => renderer.readResource(id), currentRender: async (input) => {
      try { return await renderer.render(input); }
      catch (error) { if (error instanceof DesignError && ['missing_reference', 'render_not_found'].includes(error.code)) return undefined; throw error; }
    },
  } });
  renderer.setAnnotationProvider(annotationProvider(review));
  workspace.setMutationGuard(createMutationGate(workspace, design, review));
  const systemArtifacts = new SystemArtifacts(options.stateDir);
  const workBudget = new WorkBudget(mode === 'remote' ? 8 : undefined), exportConfig = options.server?.sourceExport ?? options.sourceExport;
  const excludedRoots = [await realpath(options.registryDir ?? options.stateDir), ...(options.server ? [options.server.storeRoot] : [])];
  try { await publication?.initialize(); if (exportConfig) await validateSpool(exportConfig, excludedRoots); }
  catch (error) { await publication?.close(); await renderer.close(); await workspace.close(); throw error; }
  const downloadState: { current?: SourceExportDownloads } = {};
  const exportManager = exportConfig ? new SourceExportManager(exportConfig, workspace, review, workBudget, excludedRoots, () => downloadState.current?.activeIds() ?? new Set()) : undefined;
  const downloads = new SourceExportDownloads(workspace, exportManager); downloadState.current = downloads;
  const sourceExport = { manager: exportManager, downloads, tickets: new SourceExportTickets() };
  // The server's credential pair survives a publication restart. Domain separation
  // keeps cursor signatures independent of credentials used on the transports.
  const searchCursorKey = createHmac('sha256', token).update('design_find_elements\0').update(agentToken).digest();
  const reviewResourceLinks = new ReviewResourceLinks(token);
  const operationLifecycle = drainingOperations(createOperations({ workspace, design, review, renderer, mode, publication, publisher, systemArtifacts, reviewResourceLinks, previewOrigin: () => previewOrigin, budget: workBudget, searchCursorKey, sourceExport: { ...sourceExport, origin: () => controlOrigin } }));
  const operations = operationLifecycle.operations;
  const controlTasks = new InFlightTasks(), previewTasks = new InFlightTasks();
  let controlOrigin = '', previewOrigin = '';
  const handleSystemPreview = systemPreviewHandler({ artifacts: systemArtifacts, origin: () => previewOrigin, controlOrigin: () => controlOrigin });
  let controlListenerOrigin: string, previewListenerOrigin: string;
  const agentDispatch = new AgentDispatchService({
    workspace, review, renderer, origin: () => controlOrigin, remote: mode === 'remote',
    webhook: options.remote?.webhook, orca: options.orcaCommand, sessionsDir: options.uiSessionsDir ?? path.join(options.stateDir, 'ui-sessions'),
  });
  const remoteSessions = options.remote ? new RemoteSessions(options.stateDir, token) : undefined;
  const remoteAgents = options.remote ? new RemoteAgentTokens(options.stateDir, token) : undefined;
  const handler = createControlHandler({ mode, agentDispatch, remoteSessions, remoteAgents, statelessMcp: options.statelessMcp, electronEmbed: options.electronEmbed, embedParentOrigin: options.embedParentOrigin, loopbackAutoAuth: mode === 'local' ? (options.loopbackAutoAuth ?? true) : false, publication, readGuide, origin: () => controlOrigin, previewOrigin: () => previewOrigin, token, agentToken, publisherToken, workspace, operations, sourceExport, reviewResourceLinks, uiDir: options.uiDir ?? fileURLToPath(new URL('../../dist/ui', import.meta.url)), readResource: async (id) => {
    if (id.startsWith('attachment_') || id.startsWith('review_image_')) return review.readResource(id);
    return renderer.readResource(id);
  } });
  const control = createServer((request, response) => { void controlTasks.track(() => handler.handle(request, response)).catch(() => response.destroy()); });
  const preview = createServer((request, response) => {
    void previewTasks.track(async () => {
      try {
        assertOrigin(request, previewOrigin);
        if (!await handleSystemPreview(request, response) && !await renderer.handlePreview(request, response)) sendJson(response, 404, { ok: false, error: { code: 'missing_reference', message: 'Preview resource not found.' } });
      } catch (error) { const result = mode !== 'local' ? externalResult(failure(error)) : failure(error); if (!result.ok && !response.headersSent) sendJson(response, statusFor(result.error.code), result); else response.end(); }
    }).catch(() => response.destroy());
  });
  let unsubscribe = () => {};
  let closePromise: Promise<void> | undefined;
  function close(): Promise<void> {
    if (closePromise) return closePromise;
    operationLifecycle.stop(); handler.close(); agentDispatch.close(); unsubscribe();
    const controlStopped = closeServer(control);
    closePromise = (async () => {
      try {
        await controlTasks.drain();
        await operationLifecycle.drain();
        await agentDispatch.drain();
        await review.drainOriginals();
        await exportManager?.drain();
        // Accepted captures still need the preview origin until their final writes finish.
        await renderer.close();
      } finally {
        await closeServer(preview);
        await previewTasks.drain();
        await controlStopped;
        await publication?.close();
        await workspace.close();
      }
    })();
    return closePromise;
  }
  try {
    previewListenerOrigin = await listen(preview, options.previewPort ?? 0, options.server?.bindHost ?? options.remote?.bindHost ?? options.localBindHost);
    controlListenerOrigin = await listen(control, options.controlPort ?? 0, options.server?.bindHost ?? options.remote?.bindHost ?? options.localBindHost);
    previewOrigin = options.server?.previewOrigin ?? options.remote?.previewOrigin ?? previewListenerOrigin;
    controlOrigin = options.server?.controlOrigin ?? options.remote?.controlOrigin ?? controlListenerOrigin;
    renderer.setOrigins({ controlOrigin, previewOrigin });
  } catch (error) { await close(); throw error; }
  unsubscribe = workspace.onChange((event) => {
    if (event.type === 'project-changed' || event.type === 'preview-invalidated') publication?.invalidate();
    if (event.type === 'preview-invalidated') void renderer.invalidate(event).catch(() => { /* Next render reports its own invalidation errors. */ });
  });
  return { controlOrigin, previewOrigin, controlListenerOrigin, previewListenerOrigin, token, agentToken, operations, workspace, close };
}

