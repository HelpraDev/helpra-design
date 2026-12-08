import { previewLeaseInputSchema, previewLeasePath } from '../contracts/preview-lease.js';
import type { LocalRendererService } from '../render/renderer.types.js';
import { localPreviewSessions, previewCredential } from './preview-lease-session.js';
import { assertHttpCommentAuthor } from './http-comment-author.js';
import { mountedAgentRoutes } from './agent/http.js';
import type { AgentDispatchService } from './agent/dispatch.js';
import type { ApprovalComments } from './agent/approval-comment.js';
import type { RemoteAgentTokens } from './remote-agent-tokens.js';
import { authenticateMcp, stdioBridgeHeader } from './mcp-auth.js';
import type { RemoteSessions } from './remote-session.js';
import { createRemoteMcp } from './remote-mcp.js';
import { readDesignSystemOverview } from '../project/design-system-documents.js';
import { operationAllowed } from './operation-policy.js';
import type { ReviewResourceLinks } from './review-resource-links.js';
import { workspaceRoute, sendReviewResource } from './workspace-http.js';
import packageMetadata from '../../package.json' with { type: 'json' };
import { createHash } from 'node:crypto';
import { uiSessionHeader, uiSessionIdSchema } from '../contracts/ui-session.js';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AUTHORING_BRIEF_MAX_BYTES, PROJECT_BRIEF_MAX_BYTES } from '../contracts/project-brief.js';
import { FIND_ELEMENTS_RESPONSE_MAX_BYTES } from '../contracts/find-elements.js';
import { DesignError, idSchema } from '../contracts/common.js';
import type { OperationActor, OperationDispatcher } from '../contracts/operations.js';
import { editorTopologyInput, editorTopologyPath } from '../contracts/editor-topology.js';
import { whileResponseOpen } from './response-signal.js';
import type { ResourceData } from '../contracts/render.js';
import type { ProjectWorkspace } from '../project/workspace.js';
import { authenticate, assertHost, assertOrigin, isLoopbackAddress, trustsLoopback } from './security.js';
import type { GuideBundle } from '../contracts/guide.types.js';
import type { LegacyServiceMode, ServiceIdentity } from '../contracts/service.types.js';
import type { PublicationStore } from '../publication/store.js';
import { createMcpHandler } from './mcp-http.js';
import { externalResult } from './remote-results.js';
import { failure, statusFor } from './results.js';
import { logGitImportFailure } from './git-import-log.js';
import { downloadSourceExport } from '../source-export/download.js';
import type { SourceExportDownloads } from '../source-export/downloads.js';
import { UiAssetCache } from './ui-asset-cache.js';
import { publicAssetPolicy } from './external/public-assets.js';
import { serveUi } from './ui-http.js';
import { sendJson } from './http-json.js';
import type { SourceExportTickets } from '../source-export/tickets.js';
import { directoryPickerPath } from '../contracts/local-directory-picker.js';
import { pickLocalDirectory } from './local-directory-picker.js';
import { LocalEditorEvents } from './local-editor-events.js';
import type { ApplicationUpdates } from './application-update.js';
import { handleApplicationUpdate } from './application-update-http.js';
import type { LocalGitHttp } from './local-git-http.js';

interface HttpOptions {
  readGuide(): Promise<GuideBundle>;
  updateDisplayLease?: LocalRendererService['updateDisplayLease'];
  mode?: LegacyServiceMode;
  updates?: ApplicationUpdates;
  localGit?: LocalGitHttp;
  loopbackAutoAuth?: boolean;
  electronEmbed?: boolean;
  embedParentOrigin?: string;
  agentDispatch?: AgentDispatchService;
  approvalComments?: ApprovalComments;
  remoteSessions?: RemoteSessions;
  remoteAgents?: RemoteAgentTokens;
  statelessMcp?: boolean;
  publication?: PublicationStore;
  origin: () => string;
  previewOrigin: () => string;
  token: string;
  agentToken: string;
  publisherToken?: string;
  operations: OperationDispatcher;
  workspace: ProjectWorkspace;
  readResource(id: string): Promise<ResourceData>;
  reviewResourceLinks?: ReviewResourceLinks;
  sourceExport?: { downloads: SourceExportDownloads; tickets: SourceExportTickets };
  uiDir: string;
}

export { sendJson } from './http-json.js';

async function body(request: IncomingMessage, maximum = 10 * 1024 * 1024): Promise<unknown> {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') throw new DesignError('invalid_input', 'Send operation inputs as application/json.');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maximum) throw new DesignError('invalid_input', 'Operation input exceeds its byte limit.');
    chunks.push(buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown; }
  catch { throw new DesignError('invalid_input', 'Operation input is not valid JSON.'); }
}

export function createControlHandler(options: HttpOptions) {
  const localDisplaySessions = localPreviewSessions();
  const mode = options.mode ?? 'local';
  const loopbackAutoAuth = options.loopbackAutoAuth ?? (mode === 'local');
  const leaseSubject = previewCredential(options.token);
  const authorizeMcp = async (request: IncomingMessage, url: URL): Promise<OperationActor> => {
    if (url.pathname === '/mcp' && !url.search && await options.remoteAgents?.has(request)) return { kind: 'agent', trustedLocal: false, channel: 'mcp' };
    return authenticateMcp(request, url, options);
  };
  const mcp = createMcpHandler({ ...options, authorize: authorizeMcp });
  const remoteMcp = mode === 'remote' && !options.statelessMcp ? createRemoteMcp({ ...options, authorize: authorizeMcp }) : undefined;
  const uiAssets = new UiAssetCache();
  const uiAssetCacheControl = options.uiDir
    ? publicAssetPolicy(options.uiDir, uiAssets, 'no-cache')
    : async () => 'no-cache';
  const editorEvents = new LocalEditorEvents({ mode, workspace: options.workspace, localGit: options.localGit,
    reviewResourceLinks: options.reviewResourceLinks });
  let directoryPicker: AbortController | undefined;
  let closing = false;
  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    let maximumBytes: number | undefined;
    try {
      if (closing) throw new DesignError('service_unavailable', 'The local service is shutting down.');
      assertHost(request, options.origin());
      // A valid download ticket is itself the authority for cross-site navigation.
      // Match only the exact origin-form GET/HEAD route; all other APIs retain origin checks.
      const download = (request.method === 'GET' || request.method === 'HEAD')
        ? /^\/api\/source-exports\/(export-[a-f0-9]{64})\/(\d{10,13}-[a-f0-9]{64})$/.exec(request.url ?? '') : null;
      if (download?.[1] && download[2] && options.sourceExport) {
        await downloadSourceExport(request, response, download[1], download[2], options.sourceExport.downloads, options.sourceExport.tickets); return;
      }
      assertOrigin(request, options.origin(), { allowRootDocumentNavigation: true, allowRootFrameNavigation: Boolean(options.embedParentOrigin) });
      const url = new URL(request.url ?? '/', options.origin());
      if (url.pathname.startsWith('/api/source-exports/')) {
        const match = /^\/api\/source-exports\/(export-[a-f0-9]{64})\/(\d{10,13}-[a-f0-9]{64})$/.exec(url.pathname);
        if (!match?.[1] || !match[2] || url.search || !options.sourceExport) { response.writeHead(404); response.end(); return; }
        await downloadSourceExport(request, response, match[1], match[2], options.sourceExport.downloads, options.sourceExport.tickets); return;
      }
      if (request.method === 'GET' && url.pathname === '/api/health') {
        sendJson(response, 200, { service: 'helpra-design', version: packageMetadata.version, state: 'ready', controlOrigin: options.origin(), previewOrigin: options.previewOrigin() });
        return;
      }
      if (mode === 'remote' && url.pathname === '/mcp') {
        await (remoteMcp?.handle ?? mcp)(request, response, url, () => body(request)); return;
      }
      if (mode === 'server' && (url.pathname === '/mcp' || url.pathname.startsWith('/mcp/a/'))) {
        await mcp(request, response, url, () => body(request)); return;
      }
      if (!url.pathname.startsWith('/api/')) {
        if (request.method !== 'GET') throw new DesignError('invalid_input', 'Unsupported method.');
        await serveUi(url.pathname, request, { ...options, assetCacheControl: uiAssetCacheControl }, response, uiAssets);
        return;
      }
      if (request.method === 'GET' && url.searchParams.has('ticket') && url.pathname.startsWith('/api/resources/')) {
        const id = options.reviewResourceLinks?.resolve(url.pathname, url.searchParams);
        if (!id) throw new DesignError('forbidden', 'Review image link is invalid or expired');
        sendReviewResource(response, await options.readResource(id));
        return;
      }
      const authOptions = { loopbackAutoAuth, origin: options.origin() };
      if (options.remoteSessions && url.pathname === '/api/auth/session' && !url.search) {
        if (request.method === 'POST') {
          await options.remoteSessions.login(request, response, await body(request, 4096), options.origin());
          sendJson(response, 200, { ok: true, data: { ok: true } }); return;
        }
        if (request.method === 'DELETE') {
          await options.remoteSessions.logout(request, response);
          sendJson(response, 200, { ok: true, data: { ok: true } }); return;
        }
      }
      const cookiePrincipal = request.headers.authorization === undefined ? await options.remoteSessions?.principal(request) : undefined;
      const actor: OperationActor = cookiePrincipal ? { kind: 'human', trustedLocal: false }
        : await options.remoteAgents?.has(request) ? { kind: 'agent', trustedLocal: false }
          : authenticate(request, options.token, options.agentToken, mode, options.publisherToken, authOptions);
      if (await options.localGit?.handle(request, response, url, actor, async input => {
        const result = await options.operations.execute('design_create_design_system', input, actor);
        if (!result.ok) throw new DesignError(result.error.code, result.error.message, result.error.details);
        if (!result.data || typeof result.data !== 'object' || !('systemId' in result.data) || typeof result.data.systemId !== 'string') {
          throw new DesignError('missing_reference', 'The created design system is unavailable.');
        }
        return { ...result.data, systemId: result.data.systemId };
      }, options.previewOrigin)) return;
      const canInstallUpdate = options.updates?.mode === 'self_update' && actor.kind === 'human' && actor.trustedLocal && !options.electronEmbed;
      if (await handleApplicationUpdate(url.pathname + url.search, request.method, response,
        options.updates, canInstallUpdate, () => body(request, 1024))) return;
      const localDirectoryPicker = actor.kind === 'human' && isLoopbackAddress(request.socket.localAddress)
        && trustsLoopback(request, mode, { ...authOptions, loopbackAutoAuth: true });
      if (url.pathname === directoryPickerPath && request.method === 'POST' && !url.search) {
        if (!localDirectoryPicker) throw new DesignError('forbidden', 'The folder chooser is available only in the local editor.');
        const input = await body(request, 4096);
        if (closing || response.destroyed) return;
        if (directoryPicker) throw new DesignError('resource_limit', 'A folder chooser is already open.');
        const job = new AbortController();
        directoryPicker = job;
        const cancel = () => job.abort();
        response.once('close', cancel);
        try {
          const result = await pickLocalDirectory(options.workspace, input, job.signal);
          if (!job.signal.aborted) sendJson(response, 200, { ok: true, data: result });
        } finally {
          response.off('close', cancel);
          directoryPicker = undefined;
        }
        return;
      }
      if (options.remoteAgents && url.pathname === '/api/auth/agent-tokens' && !url.search && request.method === 'POST') {
        if (actor.kind !== 'human') throw new DesignError('forbidden', 'Owner access is required to issue an agent token');
        sendJson(response, 200, { ok: true, data: { token: await options.remoteAgents.issue() } }); return;
      }
      const rawUiSession = request.headers[uiSessionHeader];
      let preferencePrincipal: string | undefined;
      if (rawUiSession !== undefined && actor.kind === 'human') {
        const session = uiSessionIdSchema.safeParse(rawUiSession);
        if (!session.success) throw new DesignError('invalid_input', 'Invalid browser UI session.');
        const principal = cookiePrincipal ?? (trustsLoopback(request, mode, authOptions) ? 'local' : request.headers.authorization ?? '');
        preferencePrincipal = createHash('sha256').update(principal).digest('hex');
        actor.uiSession = createHash('sha256').update(principal).update('\0').update(session.data).digest('hex');
      }
      const localAgentRoutes = trustsLoopback(request, mode, authOptions);
      const privateAgentRoutes = mode !== 'local' || trustsLoopback(request, mode, { ...authOptions, loopbackAutoAuth: true });
      const permitWorkingCopy = options.publication ? async (id: string) => {
        if (!(await options.publication?.metadata(id))?.length) throw new DesignError('project_not_registered', 'Published catalog is not registered');
      } : undefined;
      if (request.method === 'POST' && url.pathname === previewLeasePath && !url.search && options.updateDisplayLease) {
        if (actor.kind !== 'human') throw new DesignError('forbidden', 'A viewing session is required');
        const implicitLocal = localAgentRoutes && request.headers.authorization === undefined;
        const credential = implicitLocal ? localDisplaySessions.require(request)
          : previewCredential(cookiePrincipal ?? request.headers.authorization ?? '');
        const parsed = previewLeaseInputSchema.safeParse(await body(request, 2048));
        if (!parsed.success || parsed.data.grant) throw new DesignError('invalid_input', 'Invalid preview display lease');
        if (!options.workspace.findWorkingCopy(parsed.data.workingCopyId)) throw new DesignError('render_not_found', 'Preview is unavailable');
        await permitWorkingCopy?.(parsed.data.workingCopyId);
        await options.updateDisplayLease(parsed.data, leaseSubject, credential);
        response.writeHead(204, { 'Cache-Control': 'no-store' }).end();
        return;
      }
      if (privateAgentRoutes && await mountedAgentRoutes({ request, response, url, actor, origin: options.origin(),
        agentDispatch: options.agentDispatch, approvalComments: options.approvalComments, permitWorkingCopy, preferencePrincipal,
        remote: mode === 'remote', hostEnabled: localAgentRoutes, legacyEnabled: mode === 'remote' || localAgentRoutes,
        body: () => body(request), send: data => sendJson(response, 200, { ok: true, data }),
      })) return;
      const approvalsListMatch = request.method === 'GET'
        ? /^\/api\/working-copies\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,199})\/approvals$/.exec(url.pathname)
        : null;
      const transitionsListMatch = request.method === 'GET'
        ? /^\/api\/working-copies\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,199})\/transitions$/.exec(url.pathname)
        : null;
      const isRecentsGet = request.method === 'GET' && url.pathname === '/api/recents';
      const isComponentDirsGet = request.method === 'GET' && /^\/api\/working-copies\/[^/]+\/component-dirs$/.test(url.pathname);
      if (url.search && url.pathname !== '/api/events' && !approvalsListMatch && !transitionsListMatch && !isRecentsGet && !isComponentDirsGet) throw new DesignError('invalid_input', 'Endpoint query parameters are not supported.');
      if (await workspaceRoute(request.method, url, actor, options.operations,
        () => body(request, url.pathname.endsWith('/review-attachments') ? 14 * 1024 * 1024 : undefined),
        result => sendJson(response, result.ok ? 200 : statusFor(result.error.code), result))) return;
      if (isRecentsGet) {
        if ([...url.searchParams.keys()].some((key) => key !== 'limit' && key !== 'workingCopyId')) throw new DesignError('invalid_input', 'Unsupported query parameter.');
        const rawLimit = url.searchParams.get('limit');
        const input: Record<string, unknown> = {};
        if (rawLimit !== null) {
          const parsed = Number(rawLimit);
          if (!Number.isInteger(parsed)) throw new DesignError('invalid_input', 'Invalid recents limit.');
          input.limit = parsed;
        }
        const workingCopyId = url.searchParams.get('workingCopyId');
        if (workingCopyId !== null) input.workingCopyId = workingCopyId;
        const result = await options.operations.execute('design_list_recents', input, actor);
        sendJson(response, result.ok ? 200 : statusFor(result.error.code), result);
        return;
      }
      if (request.method === 'POST' && url.pathname === '/api/recents') {
        const result = await options.operations.execute('design_touch_recent', await body(request), actor);
        sendJson(response, result.ok ? 200 : statusFor(result.error.code), result);
        return;
      }
      if (approvalsListMatch?.[1]) {
        const allowedParams = new Set(['status', 'canvasId', 'pageId', 'search', 'contentRevision']);
        if ([...url.searchParams.keys()].some((key) => !allowedParams.has(key))) throw new DesignError('invalid_input', 'Unsupported query parameter.');
        const input: Record<string, unknown> = { workingCopyId: approvalsListMatch[1] };
        const statuses = url.searchParams.getAll('status').flatMap((part) => part.split(',')).map((part) => part.trim()).filter(Boolean);
        if (statuses.length === 1) input.status = statuses[0];
        else if (statuses.length > 1) input.status = statuses;
        for (const key of ['canvasId', 'pageId', 'search', 'contentRevision'] as const) {
          const val = url.searchParams.get(key);
          if (val !== null) input[key] = val;
        }
        const result = await options.operations.execute('design_list_artboard_approvals', input, actor);
        sendJson(response, result.ok ? 200 : statusFor(result.error.code), result);
        return;
      }
      if (transitionsListMatch?.[1]) {
        const allowedParams = new Set(['artboardId', 'targetArtboardId', 'canvasId', 'pageId', 'contentRevision']);
        if ([...url.searchParams.keys()].some((key) => !allowedParams.has(key))) throw new DesignError('invalid_input', 'Unsupported query parameter.');
        const input: Record<string, unknown> = { workingCopyId: transitionsListMatch[1] };
        for (const key of ['artboardId', 'targetArtboardId', 'canvasId', 'pageId', 'contentRevision'] as const) {
          const val = url.searchParams.get(key);
          if (val !== null) input[key] = val;
        }
        const result = await options.operations.execute('design_list_screen_transitions', input, actor);
        sendJson(response, result.ok ? 200 : statusFor(result.error.code), result);
        return;
      }
      if ((request.method === 'POST' || request.method === 'PATCH' || request.method === 'DELETE') && url.pathname.startsWith('/api/working-copies/')) {
        const workingCopyMatch = /^\/api\/working-copies\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,199})$/.exec(url.pathname);
        if (workingCopyMatch?.[1] && request.method === 'DELETE') {
          const result = await options.operations.execute('design_remove_project', { workingCopyId: workingCopyMatch[1] }, actor);
          sendJson(response, result.ok ? 200 : statusFor(result.error.code), result);
          return;
        }
        if (workingCopyMatch?.[1] && request.method === 'PATCH') {
          const payload = await body(request);
          const merged = payload && typeof payload === 'object' && !Array.isArray(payload)
            ? { ...payload, workingCopyId: workingCopyMatch[1] }
            : { workingCopyId: workingCopyMatch[1] };
          const result = await options.operations.execute('design_update_project', merged, actor);
          sendJson(response, result.ok ? 200 : statusFor(result.error.code), result);
          return;
        }
        const createComment = request.method === 'POST'
          ? /^\/api\/working-copies\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,199})\/comments$/.exec(url.pathname)
          : null;
        if (createComment?.[1]) {
          const payload = await body(request);
          if (!payload || typeof payload !== 'object' || Array.isArray(payload) || ('workingCopyId' in payload && payload.workingCopyId !== createComment[1]))
            throw new DesignError('invalid_input', 'Comment body must belong to the requested working copy');
          assertHttpCommentAuthor('design_create_comment', payload);
          const input = { ...payload, workingCopyId: createComment[1] };
          const result = await options.operations.execute('design_create_comment', input, actor);
          sendJson(response, result.ok ? 200 : statusFor(result.error.code), result);
          return;
        }
        const deleteComment = request.method === 'DELETE'
          ? /^\/api\/working-copies\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,199})\/comments\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,199})$/.exec(url.pathname)
          : null;
        if (deleteComment?.[1] && deleteComment[2]) {
          const payload = await body(request);
          const merged = payload && typeof payload === 'object' && !Array.isArray(payload)
            ? { ...payload, workingCopyId: deleteComment[1], threadId: deleteComment[2] }
            : { workingCopyId: deleteComment[1], threadId: deleteComment[2] };
          const result = await options.operations.execute('design_delete_comment', merged, actor);
          sendJson(response, result.ok ? 200 : statusFor(result.error.code), result);
          return;
        }
        const deleteTransition = request.method === 'DELETE'
          ? /^\/api\/working-copies\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,199})\/artboards\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,199})\/transitions\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,199})$/.exec(url.pathname)
          : null;
        if (deleteTransition?.[1] && deleteTransition[2] && deleteTransition[3]) {
          const result = await options.operations.execute('design_set_screen_transitions', {
            workingCopyId: deleteTransition[1],
            artboardId: deleteTransition[2],
            transitionId: deleteTransition[3],
            targetArtboardId: null,
          }, actor);
          sendJson(response, result.ok ? 200 : statusFor(result.error.code), result);
          return;
        }
      }
      if ((request.method === 'POST' || request.method === 'PATCH') && url.pathname.startsWith('/api/working-copies/')) {
        const singleAppearance = request.method === 'PATCH'
          ? /^\/api\/working-copies\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,199})\/artboards\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,199})\/appearance$/.exec(url.pathname)
          : null;
        if (singleAppearance?.[1] && singleAppearance[2]) {
          const payload = await body(request);
          const merged = payload && typeof payload === 'object' && !Array.isArray(payload)
            ? { ...payload, workingCopyId: singleAppearance[1], artboardId: singleAppearance[2] }
            : { workingCopyId: singleAppearance[1], artboardId: singleAppearance[2] };
          const result = await options.operations.execute('design_set_artboard_appearance', merged, actor);
          sendJson(response, result.ok ? 200 : statusFor(result.error.code), result);
          return;
        }
        const singleApproval = /^\/api\/working-copies\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,199})\/artboards\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,199})\/approval$/.exec(url.pathname);
        if (singleApproval?.[1] && singleApproval[2]) {
          const payload = await body(request);
          const merged = payload && typeof payload === 'object' && !Array.isArray(payload)
            ? { ...payload, workingCopyId: singleApproval[1], artboardId: singleApproval[2] }
            : { workingCopyId: singleApproval[1], artboardId: singleApproval[2] };
          const result = await options.operations.execute('design_set_artboard_approval', merged, actor);
          sendJson(response, result.ok ? 200 : statusFor(result.error.code), result);
          return;
        }
        const batchApproval = /^\/api\/working-copies\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,199})\/approvals$/.exec(url.pathname);
        if (batchApproval?.[1]) {
          const payload = await body(request);
          const merged = payload && typeof payload === 'object' && !Array.isArray(payload)
            ? { ...payload, workingCopyId: batchApproval[1] }
            : { workingCopyId: batchApproval[1] };
          const result = await options.operations.execute('design_set_artboard_approval', merged, actor);
          sendJson(response, result.ok ? 200 : statusFor(result.error.code), result);
          return;
        }
        const artboardTransitions = /^\/api\/working-copies\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,199})\/artboards\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,199})\/transitions$/.exec(url.pathname);
        if (artboardTransitions?.[1] && artboardTransitions[2]) {
          const payload = await body(request);
          const merged = payload && typeof payload === 'object' && !Array.isArray(payload)
            ? { ...payload, workingCopyId: artboardTransitions[1], artboardId: artboardTransitions[2] }
            : { workingCopyId: artboardTransitions[1], artboardId: artboardTransitions[2] };
          const result = await options.operations.execute('design_set_screen_transitions', merged, actor);
          sendJson(response, result.ok ? 200 : statusFor(result.error.code), result);
          return;
        }
        const batchTransitions = /^\/api\/working-copies\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,199})\/transitions$/.exec(url.pathname);
        if (batchTransitions?.[1]) {
          const payload = await body(request);
          const merged = payload && typeof payload === 'object' && !Array.isArray(payload)
            ? { ...payload, workingCopyId: batchTransitions[1] }
            : { workingCopyId: batchTransitions[1] };
          const result = await options.operations.execute('design_set_screen_transitions', merged, actor);
          sendJson(response, result.ok ? 200 : statusFor(result.error.code), result);
          return;
        }
      }
      if (url.pathname === '/api/identity' && request.method === 'GET') {
        if (localAgentRoutes && actor.kind === 'human') localDisplaySessions.identify(request, response);
        const authMode = trustsLoopback(request, mode, authOptions)
          ? (options.electronEmbed ? 'electron_embed' : 'trusted_local')
          : 'remote_session';
        const embedParentOrigin = trustsLoopback(request, mode, authOptions) ? options.embedParentOrigin : undefined;
        const identity: ServiceIdentity = { actor: actor.kind, mode, authMode, previewOrigin: options.previewOrigin(), operations: options.operations.listOperationNames?.(actor) ?? options.operations.listOperations(actor).map(item => item.name), ...(embedParentOrigin ? { embedParentOrigin } : {}), ...(options.publication ? { publication: await options.publication.metadata() } : {}),
          ...(localDirectoryPicker ? { localDirectoryPicker, projectsDirectory: path.join(options.workspace.workspaceRoot, 'projects') } : {}) };
        sendJson(response, 200, { ok: true, data: identity });
        return;
      }
      if (url.pathname === '/api/operations' && request.method === 'GET') {
        sendJson(response, 200, { ok: true, data: options.operations.listOperations(actor) });
        return;
      }
      if (url.pathname === '/api/design-systems' && request.method === 'GET') {
        const result = await options.operations.execute('design_list_design_systems', {}, actor);
        sendJson(response, result.ok ? 200 : statusFor(result.error.code), result);
        return;
      }
      if (url.pathname === '/api/design-systems' && request.method === 'POST') {
        const result = await options.operations.execute('design_register_design_system', await body(request), actor);
        sendJson(response, result.ok ? 200 : statusFor(result.error.code), result);
        return;
      }
      if (url.pathname === '/api/design-systems/clone' && request.method === 'POST') {
        const result = await options.operations.execute('design_clone_design_system', await body(request), actor);
        sendJson(response, result.ok ? 200 : statusFor(result.error.code), result);
        return;
      }
      const designSystemDocs = request.method === 'GET' ? /^\/api\/design-systems\/([^/]+)\/docs$/.exec(url.pathname) : null;
      if (designSystemDocs?.[1]) {
        const systemId = idSchema.safeParse(decodeURIComponent(designSystemDocs[1]));
        if (!systemId.success || url.search) throw new DesignError('invalid_input', 'Invalid design system documents request.');
        if (!operationAllowed('design_list_ds_docs', actor, mode)) throw new DesignError('forbidden', 'Design system documentation is unavailable.');
        sendJson(response, 200, { ok: true, data: await readDesignSystemOverview(options.workspace, systemId.data) });
        return;
      }
      if (url.pathname.startsWith('/api/design-systems/')) {
        const systemId = decodeURIComponent(url.pathname.slice('/api/design-systems/'.length));
        if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(systemId)) throw new DesignError('invalid_input', 'Invalid design system ID.');
        if (request.method === 'PUT') {
          const payload = await body(request);
          const merged = payload && typeof payload === 'object' && !Array.isArray(payload) ? { ...payload, systemId } : { systemId };
          const result = await options.operations.execute('design_update_design_system', merged, actor);
          sendJson(response, result.ok ? 200 : statusFor(result.error.code), result);
          return;
        }
        if (request.method === 'DELETE') {
          const result = await options.operations.execute('design_remove_design_system', { systemId }, actor);
          sendJson(response, result.ok ? 200 : statusFor(result.error.code), result);
          return;
        }
      }
      if (url.pathname === editorTopologyPath && request.method === 'POST' && !url.search) {
        if (actor.kind !== 'human' || mode === 'server') throw new DesignError('forbidden', 'This read is available only in the editor.');
        const parsed = editorTopologyInput.safeParse(await body(request, 4096));
        if (!parsed.success) throw new DesignError('invalid_input', 'Invalid editor topology request.');
        const { offset, ...input } = parsed.data;
        await whileResponseOpen(response, async signal => {
          const result = await options.operations.execute('design_get_context', { ...input, detail: 'topology', limit: 200 },
            { ...actor, editorTopologyOffset: offset, signal });
          if (!signal.aborted) sendJson(response, result.ok ? 200 : statusFor(result.error.code), result);
        });
        return;
      }
      if (url.pathname.startsWith('/api/operations/') && request.method === 'POST') {
        if (url.search) throw new DesignError('invalid_input', 'Operation query parameters are not supported.');
        const name = url.pathname.slice('/api/operations/'.length);
        if (name === 'design_find_elements') maximumBytes = FIND_ELEMENTS_RESPONSE_MAX_BYTES;
        const cap = ['design_upload_asset', 'design_upload_review_attachment', 'design_create_comment', 'design_reply_comment', 'design_set_artboard_approval'].includes(name)
          ? 14 * 1024 * 1024 : undefined;
        const input = await body(request, cap);
        assertHttpCommentAuthor(name, input);
        if (name === 'design_get_project_brief') maximumBytes = input && typeof input === 'object' && 'view' in input && input.view === 'legacy'
          ? PROJECT_BRIEF_MAX_BYTES : AUTHORING_BRIEF_MAX_BYTES;
        const bridge = mode === 'local' && actor.kind === 'agent' && request.headers[stdioBridgeHeader] === '1';
        const controller = bridge || name === 'design_render' || name === 'design_upload_review_attachment' || name === 'design_get_context' ? new AbortController() : undefined;
        const disconnect = () => { if (!response.writableFinished) controller?.abort(); };
        if (controller) { response.once('close', disconnect); if (response.destroyed) disconnect(); }
        try {
          const result = await options.operations.execute(name, input,
            controller ? { ...actor, channel: bridge ? 'mcp' : actor.channel, signal: controller.signal } : actor);
          if (!controller?.signal.aborted) sendJson(response, result.ok ? 200 : statusFor(result.error.code), result, maximumBytes);
        } finally { response.off('close', disconnect); }
        return;
      }
      if (url.pathname.startsWith('/api/resources/') && request.method === 'GET') {
        const id = url.pathname.slice('/api/resources/'.length);
        if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(id) || url.search) throw new DesignError('invalid_input', 'Invalid resource ID.');
        const resource = await options.readResource(id);
        if (id.startsWith('review_image_')) { sendReviewResource(response, resource); return; }
        response.writeHead(200, { 'Content-Type': resource.mimeType, 'Content-Length': resource.bytes.length, 'Content-Disposition': `attachment; filename="${resource.name.replace(/[^A-Za-z0-9._-]/g, '_')}"`, 'Cache-Control': 'no-store' });
        response.end(resource.bytes);
        return;
      }
      if (url.pathname === '/api/events' && request.method === 'GET') return await editorEvents.open(request, response, url);
      throw new DesignError('missing_reference', 'Endpoint not found.');
    } catch (error) {
      const result = mode !== 'local' ? externalResult(failure(error)) : failure(error);
      if (!result.ok) logGitImportFailure(request, statusFor(result.error.code), result.error.code, error);
      if (!result.ok && result.error.code === 'unauthorized') response.setHeader('WWW-Authenticate', 'Bearer realm="helpra-design"');
      if (!response.headersSent && !result.ok) sendJson(response, statusFor(result.error.code), result, maximumBytes);
      else response.end();
    }
  }
  return { handle, close() { closing = true; directoryPicker?.abort(); uiAssets.close(); remoteMcp?.close(); editorEvents.close(); } };
}
