import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { dispatchIdSchema, ideSelectionSchema, requestDispatchSchema } from '../../contracts/agent-targets.js';
import { DesignError, idSchema } from '../../contracts/common.js';
import type { OperationActor } from '../../contracts/operations.js';
import { bridgeRegistrationSchema, dispatchResultSchema, type AgentDispatchService } from './dispatch.js';

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new DesignError('invalid_input', 'Invalid agent delivery request');
  return result.data;
}

export async function agentRoute(options: {
  request: IncomingMessage; response: ServerResponse; url: URL; origin: string; actor: OperationActor;
  agentDispatch: AgentDispatchService; remote: boolean; hostEnabled: boolean; body: () => Promise<unknown>;
  send: (value: unknown) => void;
}): Promise<boolean> {
  const { request, response, url, origin, actor, agentDispatch, remote, hostEnabled, body, send } = options;
  const { method } = request, pathname = url.pathname;
  const userAgent = request.headers['user-agent'] ?? '';
  const user = () => {
    if (actor.kind !== 'human') throw new DesignError('forbidden', 'Human identity required');
    return actor.uiSession;
  };
  const session = () => {
    const id = user();
    if (!id) throw new DesignError('invalid_input', 'A browser session is required');
    return id;
  };
  if (pathname === '/api/agent-targets' && method === 'GET') {
    send(await agentDispatch.targets(user(), origin, userAgent)); return true;
  }
  if (['/api/agent-targets', '/api/agent-targets/select', '/api/ui-session/ide-target'].includes(pathname) && method === 'POST') {
    const id = session();
    const { ideId } = parse(ideSelectionSchema, await body());
    await agentDispatch.select(id, ideId, origin, userAgent);
    send({ ok: true }); return true;
  }
  const dispatch = /^\/api\/comments\/([^/]+)\/dispatch-agent$/.exec(pathname);
  if (dispatch && method === 'POST') {
    const id = session();
    const input = parse(requestDispatchSchema, await body());
    if (input.hostTarget && (!hostEnabled || remote)) throw new DesignError('forbidden', 'Native host is unavailable');
    send(await agentDispatch.dispatch(parse(idSchema, dispatch[1]), input, {
      session: id, origin, userAgent, hostEnabled: hostEnabled && !remote,
    }));
    return true;
  }
  const statuses = /^\/api\/working-copies\/([^/]+)\/comments\/([^/]+)\/dispatches$/.exec(pathname);
  if (statuses && method === 'GET') {
    user();
    send(await agentDispatch.statuses(parse(idSchema, statuses[1]), parse(idSchema, statuses[2])));
    return true;
  }
  if (pathname === '/api/orca-bridge/events' && method === 'POST' && remote) {
    if (actor.kind !== 'agent') throw new DesignError('forbidden', 'Bridge agent credential required');
    agentDispatch.registerBridge(parse(bridgeRegistrationSchema, await body()), response);
    return true;
  }
  const outcome = /^\/api\/(agent-dispatch|orca-bridge)\/([^/]+)\/result$/.exec(pathname);
  if (outcome && method === 'POST') {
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
