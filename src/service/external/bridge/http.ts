import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { agentContractHeader, requestAgentDeliverySchema, selectAgentTargetSchema } from '../../../contracts/agent-delivery.js';
import { sessionIdeHeader, sessionIdeSchema } from '../../../contracts/agent-providers.js';
import { bridgeGenerationSchema, bridgeIdSchema, bridgePath, bridgeSessionHeaders, bridgeSignatureSchema } from '../../../contracts/bridge.js';
import { idSchema } from '../../../contracts/common.schemas.js';
import { canvasDeliveryRequestSchema, canvasTaskRequestSchema, canvasTaskRoute } from '../../../contracts/canvas-task.js';
import { DesignError } from '../../../contracts/design-error.js';
import { sendJson } from '../../http-json.js';
import { unavailableTarget } from '../policy.js';
import { header, readAuthJson } from '../request.js';
import type { ExternalStore } from '../store.js';
import type { ExternalSubjects } from '../subjects.js';
import type { WriteFence } from '../write-fence.js';
import type { BridgeAccess } from './access.js';
import type { BridgeDispatch } from './dispatch.js';
import { sameProject, bridgeResponseLimit, heartbeatInput, installInput, registerInput, resultInput, workKey } from './protocol.js';
import { BridgeRegistrations } from './register.js';
import type { BridgeStreams } from './stream.js';
import { bridgeHash } from './targets.js';

const copyTargets = /^\/api\/working-copies\/([^/]+)\/agent-targets(\/select)?$/u;
const statuses = /^\/api\/working-copies\/([^/]+)\/comments\/([^/]+)\/dispatches$/u;
const send = /^\/api\/comments\/([^/]+)\/dispatch-agent$/u;
const presence = bridgePath + '/presence';

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new DesignError('invalid_input', 'Invalid bridge request.');
  return parsed.data;
}

export class ExternalBridgeHttp {
  private readonly registrations: BridgeRegistrations;
  constructor(private readonly ports: {
    store: ExternalStore; subjects: ExternalSubjects; access: BridgeAccess; dispatch: BridgeDispatch; streams: BridgeStreams;
    writes: WriteFence; instanceId: string;
  }) {
    this.registrations = new BridgeRegistrations(ports.store, ports.instanceId);
  }

  matches(path: string) {
    return path.startsWith(bridgePath + '/') || copyTargets.test(path) || statuses.test(path) || send.test(path) || canvasTaskRoute.test(path);
  }

  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    if (url.search) throw unavailableTarget();
    const reply = (data: unknown) => sendJson(response, 200, { ok: true, data }, bridgeResponseLimit);
    if (url.pathname.startsWith(bridgePath + '/') && url.pathname !== presence) {
      await this.native(request, response, url.pathname.slice(bridgePath.length + 1), reply);
      return;
    }
    const { access, dispatch, subjects } = this.ports;
    const subject = await subjects.authenticate(request, 'http');
    const { pathname } = url;
    if (pathname === presence && request.method === 'GET') return reply(await access.presence(subject));
    const sessionIde = sessionIdeSchema.safeParse(header(request, sessionIdeHeader.toLowerCase())).data;
    const scoped = copyTargets.exec(pathname);
    if (scoped) {
      const copy = parse(idSchema, scoped[1]);
      if (!scoped[2] && request.method === 'GET') return reply(await access.list(subject, copy, sessionIde));
      if (scoped[2] && request.method === 'POST') return reply(await access.select(subject, copy, parse(selectAgentTargetSchema, await readAuthJson(request)), sessionIde));
    }
    if (header(request, agentContractHeader.toLowerCase()) !== '2') throw unavailableTarget();
    const task = canvasTaskRoute.exec(pathname);
    if (task && !task[2] && request.method === 'POST') {
      return reply(await dispatch.sendCanvasTask(subject, parse(idSchema, task[1]), parse(canvasDeliveryRequestSchema, await readAuthJson(request, 96 * 1024)), sessionIde));
    }
    const fence = task?.[3] === '/fence';
    if (task?.[2] && request.method === (fence ? 'POST' : 'GET')) {
      return reply(await dispatch.canvasTaskStatus(subject, parse(idSchema, task[1]), parse(canvasTaskRequestSchema.shape.operationId, task[2]), fence));
    }
    const thread = send.exec(pathname);
    if (thread && request.method === 'POST') {
      const input = parse(requestAgentDeliverySchema, await readAuthJson(request));
      return reply(await dispatch.send(subject, parse(idSchema, thread[1]), input, sessionIde));
    }
    const list = statuses.exec(pathname);
    if (list && request.method === 'GET') return reply(await dispatch.statuses(subject, parse(idSchema, list[1]), parse(idSchema, list[2])));
    throw unavailableTarget();
  }

  private async native(request: IncomingMessage, response: ServerResponse, route: string, reply: (value: unknown) => void): Promise<void> {
    const { subjects, store, streams, access, dispatch, writes, instanceId } = this.ports;
    const principal = await subjects.authenticateBridge(request);
    const { subject, ownerId } = principal;
    const body = () => readAuthJson(request, 192 * 1024);
    if (route === 'projects' && request.method === 'GET') {
      return reply({ ownerId, instanceId, projects: await access.projects(subject) });
    }
    if (route === 'challenge' && request.method === 'POST') {
      return reply(this.registrations.issue(principal, parse(installInput, await body()).installId));
    }
    if (route === 'register' && request.method === 'POST') {
      const { lease, peer } = await this.registrations.register(principal, parse(registerInput, await body()));
      streams.replace(peer);
      return reply({ ...lease, credentialExpiresAt: principal.expiresAt });
    }
    const sessionId = parse(bridgeIdSchema, header(request, bridgeSessionHeaders.id));
    const generation = parse(bridgeGenerationSchema, Number(header(request, bridgeSessionHeaders.generation)));
    const signature = parse(bridgeSignatureSchema, header(request, bridgeSessionHeaders.proof));
    if (route === 'events' && request.method === 'GET') {
      const peer = this.registrations.take(principal, sessionId, generation, signature);
      // Event IDs are hints. SQLite receipts drive catch-up after every new generation.
      return streams.open(response, peer, signature, async stream => {
        if (!stream.projects.length) return;
        const fresh = await subjects.bridgePrincipal(peer.credentialDigest);
        await access.verifyProjects(fresh.subject, stream.projects);
      });
    }
    if (request.method !== 'POST') throw unavailableTarget();
    const stream = streams.active(principal, sessionId, generation, signature);
    const { peer } = stream;
    if (route === 'heartbeat') {
      const { targets, discoveries, discoveryOverflow } = parse(heartbeatInput, await body());
      return reply(await writes.run(async () => {
        const fresh = await subjects.bridgePrincipal(peer.credentialDigest);
        const projects = await access.projects(fresh.subject);
        if (stream.projects.some(project => !projects.some(current => sameProject(current, project)))) {
          stream.response.end();
          throw unavailableTarget();
        }
        const allowed = targets.filter(({ project }) => project && projects.some(allowed => sameProject(project, allowed)));
        const unique = [...new Map(allowed.map(row => [JSON.stringify([row.target.providerId, row.target.instanceId, row.target.targetRef, row.project?.projectKey]), row])).values()];
        const lease = await store.bridge({ action: 'heartbeat', peer, targets: unique, now: Date.now() });
        if (!lease || stream.response.writableEnded) throw unavailableTarget();
        stream.projects = projects;
        stream.advertised = true;
        stream.discoveries = discoveries.filter(row => projects.some(project => sameProject(row.project, project)));
        stream.discoveryOverflow = discoveryOverflow === true;
        stream.roster = bridgeHash([stream.discoveryOverflow, [...unique, ...stream.discoveries].map(row => bridgeHash(row)).sort()]);
        return { projects, leaseExpires: lease.leaseExpires };
      }));
    }
    if (route === 'next' && stream.advertised) return reply(await dispatch.next(peer));
    if (route === 'started') return reply(await dispatch.started(peer, parse(workKey, await body())));
    if (route === 'result' || route === 'decline') {
      const { report, ...key } = parse(resultInput, await body());
      return reply(await dispatch.finish(peer, key, report, route));
    }
    throw unavailableTarget();
  }
}
