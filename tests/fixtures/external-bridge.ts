import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { get, type OutgoingHttpHeaders } from 'node:http';
import { get as getTls } from 'node:https';
import { z } from 'zod';
import { agentContractHeader, agentDeliveryReceiptSchema, agentDeliveryStatusesSchema, scopedAgentTargetsSchema } from '../../src/contracts/agent-delivery.js';
import type { AgentTargetKey } from '../../src/contracts/agent-providers.js';
import { bridgeChallengeSchema, bridgePath, bridgePresenceSchema, bridgeProof, bridgeSessionHeaders, type BridgeChallenge } from '../../src/contracts/bridge.js';
import { keyOfTarget } from '../../src/shared/agent-dispatch.js';
import { heartbeatReply, registerReply, workSchema, type Advertisement, type BridgeLease, type BridgeProject, type BridgeWorkKey } from '../../src/service/external/bridge/protocol.js';
import { bridgeHash } from '../../src/service/external/bridge/targets.js';
import { result } from './external-account.js';
import type { ExternalEditorFixture } from './external-editor.js';
import { bearer } from './external-oauth.js';

export const bridgePresence = (fixture: ExternalEditorFixture, headers: OutgoingHttpHeaders) =>
  fixture.raw(bridgePath + '/presence', headers).then(response => result(response, bridgePresenceSchema));

export const copyAgentPath = (workingCopyId: string) => `/api/working-copies/${workingCopyId}/agent-targets`;

export async function selectTarget(fixture: ExternalEditorFixture, headers: OutgoingHttpHeaders, provider: 'orca' | 't3code', device?: string) {
  const route = copyAgentPath(fixture.a.workingCopyId);
  const list = result(await fixture.raw(route, headers), scopedAgentTargetsSchema);
  const target = list.targets.find(item => item.providerId === provider && (!device || item.environment.label === device));
  if (!target) throw new Error('Expected bridge target not found.');
  const destination = keyOfTarget(target);
  const response = await fixture.raw(route + '/select', headers, 'POST', { destination, expectedSelectionVersion: list.selectionVersion });
  result(response, scopedAgentTargetsSchema);
  return destination;
}

export const receiptHeaders = (headers: OutgoingHttpHeaders) => ({ ...headers, [agentContractHeader]: '2' });
export const dispatchRoute = (threadId: string) => `/api/comments/${threadId}/dispatch-agent`;

export async function bridgeComment(fixture: ExternalEditorFixture, headers: OutgoingHttpHeaders, body = 'Review the selected region') {
  const { workingCopyId, projectId } = fixture.a;
  const artboardId = 'artboard-landing-desktop';
  const { renderId, contentRevision, viewport, theme, scenario } = await fixture.success('design_render', { workingCopyId, artboardId }, headers);
  const thread = await fixture.success('design_create_comment', { workingCopyId, body,
    target: { kind: 'region', projectId, artboardId, rect: { x: 20, y: 20, width: 80, height: 60 } },
    observed: { renderId, contentRevision, viewport, theme, scenario, scroll: { x: 0, y: 0 } },
  }, headers);
  const message = thread.messages[0];
  if (!message) throw new Error('Missing test comment.');
  return { workingCopyId, threadId: thread.id, messageId: message.id };
}

export async function dispatchComment(fixture: ExternalEditorFixture, headers: OutgoingHttpHeaders,
  { threadId, ...message }: Awaited<ReturnType<typeof bridgeComment>>, destination?: AgentTargetKey, retry?: boolean) {
  return result(await fixture.raw(dispatchRoute(threadId), receiptHeaders(headers), 'POST', { ...message, destination, retry }),
    z.object({ dispatch: agentDeliveryReceiptSchema })).dispatch;
}

export async function receipts(fixture: ExternalEditorFixture, headers: OutgoingHttpHeaders, workingCopyId: string, threadId: string) {
  const route = `/api/working-copies/${workingCopyId}/comments/${threadId}/dispatches`;
  return result(await fixture.raw(route, receiptHeaders(headers)), agentDeliveryStatusesSchema);
}

export function fixtureInstallation(installId = randomUUID()) {
  const keys = generateKeyPairSync('ed25519');
  return { installId, publicKey: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    sign: (challenge: BridgeChallenge, session?: BridgeLease) => sign(null, Buffer.from(bridgeProof(challenge, session)), keys.privateKey).toString('base64url') };
}

export function bridgeTarget(project: BridgeProject | null = null, seed = 'current-id'): Advertisement {
  return { identity: bridgeHash(seed), project, target: {
    providerId: 'orca', instanceId: 'orca', targetRef: 'orca_session_id:same-test-chat', label: 'Review chat', transport: 'local-cli',
    project: { label: 'Design fixture', match: 'exact' }, environment: { label: 'Orca', locality: 'same-host' },
    selectable: true, state: 'ready', capabilities: { mode: 'push', imageModes: ['local-path'], idempotentDispatch: false, receiptLookup: false },
  } };
}

export async function registerBridge(fixture: ExternalEditorFixture, token: string, installation = fixtureInstallation(), deviceLabel = 'Fixture device') {
  const credentials = bearer(token);
  const { installId, publicKey } = installation;
  const challenge = result(await fixture.raw(bridgePath + '/challenge', credentials, 'POST', { installId }), bridgeChallengeSchema);
  const registration = { installId, publicKey, nonce: challenge.nonce, proof: installation.sign(challenge), deviceLabel };
  const lease = result(await fixture.raw(bridgePath + '/register', credentials, 'POST', registration), registerReply);
  const headers = { ...credentials, [bridgeSessionHeaders.id]: lease.sessionId,
    [bridgeSessionHeaders.generation]: String(lease.generation), [bridgeSessionHeaders.proof]: installation.sign(challenge, lease) };
  return { lease, headers, registration, raw: (route: string, input?: unknown) =>
    fixture.raw(bridgePath + '/' + route, headers, input === undefined ? 'GET' : 'POST', input) };
}

export async function openBridge(fixture: ExternalEditorFixture, token: string, options: {
  installation?: ReturnType<typeof fixtureInstallation>; deviceLabel?: string; targets?: Advertisement[];
} = {}) {
  const native = await registerBridge(fixture, token, options.installation, options.deviceLabel);
  const origin = new URL(fixture.controlOrigin);
  const connect = fixture.controlCa ? getTls : get;
  let ended = Promise.resolve();
  const request = await new Promise<ReturnType<typeof get>>((resolve, reject) => {
    const stream = connect({ hostname: '127.0.0.1', port: fixture.controlPort, path: bridgePath + '/events',
      ...(fixture.controlCa ? { ca: fixture.controlCa, servername: origin.hostname } : {}),
      headers: { Host: origin.host, ...native.headers, Accept: 'text/event-stream' } }, response => {
      if (response.statusCode !== 200) { response.resume(); reject(new Error(`Could not open SSE (${response.statusCode}).`)); return; }
      ended = new Promise<void>(done => { response.once('close', done); });
      response.once('data', () => resolve(stream));
      response.resume();
    });
    stream.on('error', reject);
  });
  const { projectKey, workingCopyId } = fixture.a;
  const advertise = (targets = [bridgeTarget({ projectKey, workingCopyId })]) =>
    native.raw('heartbeat', { targets }).then(response => result(response, heartbeatReply));
  await advertise(options.targets);
  return { ...native, advertise, ended, close: () => request.destroy(),
    next: () => native.raw('next', {}).then(response => result(response, workSchema.nullable())),
    start: (work: BridgeWorkKey) => native.raw('started', workIdentity(work)) };
}

export function workIdentity({ dispatchId, attempt, payloadHash }: BridgeWorkKey): BridgeWorkKey {
  return { dispatchId, attempt, payloadHash };
}
