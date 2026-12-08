import type { IncomingMessage, ServerResponse } from 'node:http';
import { orcaBrowserContextHeader, orcaBrowserContextSchema, orcaCurrentDeliveryHeader, orcaPageEnrollmentHeader,
  orcaPageEnrollmentSchema, orcaPageProofHeader, orcaPageProofSchema } from '../../contracts/orca-browser-context.js';
import { z } from 'zod';
import { dispatchIdSchema, ideSelectionSchema, requestDispatchSchema } from '../../contracts/agent-targets.js';
import { canvasDeliveryRequestSchema, canvasTaskRequestSchema, canvasTaskRoute } from '../../contracts/canvas-task.js';
import { agentContractHeader, agentRuntimeStatusHeader, agentSelectionScopeHeader, bindT3TargetSchema, requestAgentDeliverySchema, selectAgentTargetSchema } from '../../contracts/agent-delivery.js';
import { ideStatusPath, sessionIdeHeader, sessionIdeSchema } from '../../contracts/agent-providers.js';
import { DesignError, idSchema } from '../../contracts/common.js';
import type { OperationActor } from '../../contracts/operations.js';
import type { AgentBrowser } from './provider-contract.js';
import type { AgentDispatchService } from './dispatch.js';
import { bridgeRegistrationSchema, dispatchResultSchema } from './legacy-channels.js';
import { approvalCommentRoute } from './approval-comment-http.js';
import type { ApprovalComments } from './approval-comment.js';

export async function mountedAgentRoutes(options: Omit<Parameters<typeof agentRoute>[0], 'agentDispatch'> & {
  agentDispatch?: AgentDispatchService;
  approvalComments?: ApprovalComments;
}) {
  if (options.url.search) return false;
  return Boolean(options.agentDispatch && await agentRoute({ ...options, agentDispatch: options.agentDispatch })
    || options.approvalComments && await approvalCommentRoute(options.request.method, options.url.pathname,
      options.actor, { ...options, service: options.approvalComments }));
}

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new DesignError('invalid_input', 'Invalid agent delivery request');
  return result.data;
}

async function agentRoute(options: {
  request: IncomingMessage; response: ServerResponse; url: URL; origin: string; actor: OperationActor;
  agentDispatch: AgentDispatchService; remote: boolean; hostEnabled: boolean; legacyEnabled: boolean; body: () => Promise<unknown>;
  permitWorkingCopy?: (workingCopyId: string) => Promise<void>;
  preferencePrincipal?: string;
  send: (value: unknown) => void;
}): Promise<boolean> {
  const { request, response, url, origin, actor, agentDispatch, remote, hostEnabled, legacyEnabled, body, send } = options;
  const { method } = request, pathname = url.pathname;
  const userAgent = request.headers['user-agent'] ?? '';
  const runtimeStatus = request.headers[agentRuntimeStatusHeader.toLowerCase()];
  const revalidate = method === 'GET' && request.headers['cache-control'] === 'no-cache';
  const user = () => {
    if (actor.kind !== 'human') throw new DesignError('forbidden', 'Human identity required');
    return actor.uiSession;
  };
  const session = () => {
    const id = user();
    if (!id) throw new DesignError('invalid_input', 'A browser session is required');
    return id;
  };
  const browser = (allowEnrollment = false): AgentBrowser => {
    const header = request.headers[orcaBrowserContextHeader];
    const orcaContext = !remote && header !== undefined ? parse(orcaBrowserContextSchema, header) : undefined;
    const proof = request.headers[orcaPageProofHeader];
    const attempt = request.headers[orcaPageEnrollmentHeader];
    const enrollment = orcaContext === 'external' && attempt !== undefined ? parse(orcaPageEnrollmentSchema, attempt) : undefined;
    const orcaEnrollment = !allowEnrollment && Array.isArray(enrollment) ? enrollment[2] ?? 'pending' : enrollment;
    return { session: session(), origin, userAgent, hostEnabled, revalidate, orcaContext, preferencePrincipal: options.preferencePrincipal,
      orcaEnrollment,
      orcaPageProof: !remote && proof !== undefined ? parse(orcaPageProofSchema, proof) : undefined,
      reportOrcaPageProof: proof => { if (!response.headersSent) response.setHeader(orcaPageProofHeader, proof); },
      reportOrcaEnrollment: status => { if (!response.headersSent) response.setHeader(orcaPageEnrollmentHeader, status); },
      orcaPages: new Map(), followOrcaCurrent: Boolean(orcaContext && request.headers[orcaCurrentDeliveryHeader] === '1'),
      sessionIde: sessionIdeSchema.safeParse(request.headers[sessionIdeHeader.toLowerCase()]).data };
  };
  const version = () => {
    const value = request.headers[agentContractHeader.toLowerCase()];
    if (value === '2') return 2;
    if (value !== undefined) throw new DesignError('invalid_input', 'Unsupported agent delivery contract version');
    return 1;
  };
  const task = canvasTaskRoute.exec(pathname);
  const fence = task?.[3] === '/fence';
  if (task && method === (task[2] && !fence ? 'GET' : 'POST') && hostEnabled && !remote && version() === 2) {
    const context = browser();
    const workingCopyId = parse(idSchema, task[1]);
    await options.permitWorkingCopy?.(workingCopyId);
    send(task[2]
      ? await agentDispatch.commentPoolStatus(workingCopyId, parse(canvasTaskRequestSchema.shape.operationId, task[2]), fence)
      : await agentDispatch.sendCanvasTask(workingCopyId, parse(canvasDeliveryRequestSchema, await body()), context));
    return true;
  }
  const scoped = /^\/api\/working-copies\/([^/]+)\/agent-targets(\/select|\/t3code\/bind)?$/.exec(pathname);
  if (scoped && (scoped[2] ? method === 'POST' : method === 'GET')) {
    const context = browser(method === 'GET');
    const workingCopyId = parse(idSchema, scoped[1]);
    await options.permitWorkingCopy?.(workingCopyId);
    const result = scoped[2] === '/select'
      ? await agentDispatch.selectTarget(workingCopyId, parse(selectAgentTargetSchema, await body()), context)
      : scoped[2] === '/t3code/bind'
        ? await agentDispatch.bindTarget(workingCopyId, parse(bindT3TargetSchema, await body()), context)
        : await agentDispatch.scopedTargets(workingCopyId, context);
    const { selectionScope, ...unscoped } = result;
    if (runtimeStatus === '2') send(request.headers[agentSelectionScopeHeader.toLowerCase()] === '1' ? result : unscoped);
    else {
      const { providers, currentOrcaLabel, orcaRestoration, ...legacy } = unscoped;
      send({ ...legacy, providers: runtimeStatus === '1' ? providers : providers.map(({ runtimeDetected, ...provider }) => provider) });
    }
    return true;
  }
  if (pathname === ideStatusPath && method === 'GET') {
    send(await agentDispatch.activeIdeProviders(browser(), legacyEnabled, options.permitWorkingCopy)); return true;
  }
  if (legacyEnabled && pathname === '/api/agent-targets' && method === 'GET') {
    send(await agentDispatch.targets(user(), origin, userAgent, revalidate)); return true;
  }
  if (legacyEnabled && ['/api/agent-targets', '/api/agent-targets/select', '/api/ui-session/ide-target'].includes(pathname) && method === 'POST') {
    const id = session();
    const { ideId } = parse(ideSelectionSchema, await body());
    await agentDispatch.select(id, ideId, origin, userAgent);
    send({ ok: true }); return true;
  }
  const dispatch = /^\/api\/comments\/([^/]+)\/dispatch-agent$/.exec(pathname);
  if (dispatch && method === 'POST') {
    const contract = version();
    if (contract === 1 && !legacyEnabled) return false;
    const context = browser();
    const threadId = parse(idSchema, dispatch[1]);
    if (contract === 2) {
      const input = parse(requestAgentDeliverySchema, await body());
      await options.permitWorkingCopy?.(input.workingCopyId);
      if (input.destination?.providerId === 'host' && !hostEnabled) throw new DesignError('forbidden', 'Native host is unavailable');
      send(await agentDispatch.dispatchV2(threadId, input, context, runtimeStatus === '2'));
    } else {
      const input = parse(requestDispatchSchema, await body());
      if (input.hostTarget && !hostEnabled) throw new DesignError('forbidden', 'Native host is unavailable');
      send(await agentDispatch.dispatch(threadId, input, context, runtimeStatus === '2'));
    }
    return true;
  }
  const statuses = /^\/api\/working-copies\/([^/]+)\/comments\/([^/]+)\/dispatches$/.exec(pathname);
  if (statuses && method === 'GET') {
    const contract = version();
    if (contract === 1 && !legacyEnabled) return false;
    const workingCopyId = parse(idSchema, statuses[1]);
    if (contract === 2) { session(); await options.permitWorkingCopy?.(workingCopyId); }
    else user();
    send(await agentDispatch.statuses(workingCopyId, parse(idSchema, statuses[2]), contract));
    return true;
  }
  if (pathname === '/api/orca-bridge/events' && method === 'POST' && remote) {
    if (actor.kind !== 'agent') throw new DesignError('forbidden', 'Bridge agent credential required');
    await agentDispatch.registerBridge(parse(bridgeRegistrationSchema, await body()), response);
    return true;
  }
  const outcome = /^\/api\/(agent-dispatch|orca-bridge)\/([^/]+)\/result$/.exec(pathname);
  if (outcome && method === 'POST' && legacyEnabled) {
    const dispatchId = parse(dispatchIdSchema, outcome[2]);
    if (outcome[1] === 'orca-bridge') {
      if (!remote || actor.kind !== 'agent') throw new DesignError('forbidden', 'Bridge agent credential required');
      const { bridgeId, ...result } = parse(dispatchResultSchema.extend({ bridgeId: bridgeRegistrationSchema.shape.bridgeId }), await body());
      send(await agentDispatch.acknowledge(dispatchId, result, undefined, bridgeId));
    } else {
      const id = session();
      if (!hostEnabled || remote) throw new DesignError('forbidden', 'Native host is unavailable');
      send(await agentDispatch.acknowledge(dispatchId, parse(dispatchResultSchema, await body()), id));
    }
    return true;
  }
  return false;
}
