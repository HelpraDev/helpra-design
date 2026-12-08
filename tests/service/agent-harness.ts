import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { agentContractHeader, agentDeliveryReceiptSchema, agentDeliveryStatusesSchema, scopedAgentTargetsSchema } from '../../src/contracts/agent-delivery.js';
import type { AgentTargetKey } from '../../src/contracts/agent-providers.js';
import { approvalCommentResultSchema, type ApprovalCommentRequest } from '../../src/contracts/approval-comment.js';
import type { SetArtboardApprovalInput } from '../../src/contracts/artboard-approval.js';
import type { OperationName, OperationOutputMap } from '../../src/contracts/operations.js';
import { uiSessionHeader } from '../../src/contracts/ui-session.js';
import { createDemoProject } from '../../src/project/index.js';
import { createService, type ServiceOptions } from '../../src/service/index.js';
import { requestLoopback } from '../../src/service/loopback-http.js';
import { keyOfTarget } from '../../src/shared/agent-dispatch.js';
import { t3Fixture } from '../fixtures/t3code.js';

const human = { kind: 'human', trustedLocal: true } as const;
export const board = 'artboard-landing-desktop';
export const electron = 'Helpra Chromium Electron/36.0';

export async function jsonData<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  const body: unknown = await response.json();
  if (!response.ok) throw new Error('Fixture request returned ' + response.status + ' ' + JSON.stringify(body));
  return z.object({ ok: z.literal(true), data: schema }).parse(body).data;
}

export async function agentFixture(
  overrides: Pick<ServiceOptions, 'orcaCommand' | 'remote' | 'loopbackAutoAuth' | 'uiDir'> = {}, env?: NodeJS.ProcessEnv,
  prepareProject?: (root: string) => Promise<void>,
) {
  const root = await mkdtemp(path.join(tmpdir(), 'helpra-agent-service-'));
  const stateDir = path.join(root, 'state');
  const projectRoot = path.join(stateDir, 'project');
  const fake = await t3Fixture(root);
  const token = randomUUID() + randomUUID(), agentToken = randomUUID() + randomUUID();
  const session = randomUUID();
  const start = (options: Partial<ServiceOptions> = {}) => createService({
    stateDir, token, agentToken, controlPort: 0, previewPort: 0, t3Environment: { ...fake.env, ...env }, ...overrides, ...options,
  });
  await createDemoProject(projectRoot);
  await prepareProject?.(projectRoot);
  let service = await start();
  const execute = async <N extends OperationName>(name: N, input: unknown) => {
    const result = await service.operations.execute(name, input, human);
    if (!result.ok) throw new Error(name + ' returned ' + result.error.code + ': ' + result.error.message);
    // The service dispatcher also serves JSON/RPC, which erases the operation-specific output type.
    return result.data as OperationOutputMap[N];
  };
  const { workingCopyId, projectId, contentRevision } = await execute('design_open_project', { rootPath: projectRoot });
  const targetPath = '/api/working-copies/' + workingCopyId + '/agent-targets';
  const approvalPath = '/api/working-copies/' + workingCopyId + '/artboards/' + board + '/approval-comment';
  function request(route: string, input?: unknown, headers: Record<string, string> = {}, v2 = true) {
    const origin = new URL(service.controlOrigin);
    return requestLoopback(service.controlListenerOrigin + route, {
      method: input === undefined ? 'GET' : 'POST',
      headers: { Host: origin.host, Authorization: 'Bearer ' + token, [uiSessionHeader]: session,
        ...(v2 ? { [agentContractHeader]: '2' } : {}), 'Content-Type': 'application/json', ...headers },
      body: input === undefined ? undefined : JSON.stringify(input), signal: AbortSignal.timeout(30000),
    });
  }
  const targets = (headers?: Record<string, string>) => request(targetPath, undefined, headers).then(response => jsonData(response, scopedAgentTargetsSchema));
  async function choose(thread: string, headers?: Record<string, string>) {
    const { targets: all, selectionVersion } = await targets(headers);
    const target = all.find(item => item.targetRef === 't3code:thread:' + thread);
    if (!target) throw new Error('Missing T3 target ' + thread);
    const destination = keyOfTarget(target);
    await jsonData(await request(targetPath + '/select', { destination, expectedSelectionVersion: selectionVersion }, headers), scopedAgentTargetsSchema);
    return destination;
  }
  async function render() { return execute('design_render', { workingCopyId, artboardId: board }); }
  async function comment(body: string) {
    const { contentRevision, renderId, theme, viewport, scenario } = await render();
    const saved = await execute('design_create_comment', {
      workingCopyId, body, target: { kind: 'region', artboardId: board, projectId, rect: { x: 20, y: 20, width: 80, height: 60 } },
      observed: { contentRevision, renderId, theme, viewport, scenario, scroll: { x: 0, y: 0 } },
    });
    const message = saved.messages[0];
    if (!message) throw new Error('Missing comment message');
    return { thread: saved, input: { workingCopyId, messageId: message.id } };
  }
  function postDispatch(saved: Awaited<ReturnType<typeof comment>>, destination?: AgentTargetKey, retry?: boolean) {
    return request('/api/comments/' + saved.thread.id + '/dispatch-agent', { ...saved.input, destination, retry });
  }
  function dispatch(saved: Awaited<ReturnType<typeof comment>>, destination?: AgentTargetKey, retry?: boolean) {
    return postDispatch(saved, destination, retry).then(response => jsonData(response, z.object({ dispatch: agentDeliveryReceiptSchema })));
  }
  function statuses(threadId: string) {
    return request('/api/working-copies/' + workingCopyId + '/comments/' + threadId + '/dispatches')
      .then(response => jsonData(response, agentDeliveryStatusesSchema));
  }
  return {
    root, stateDir, projectRoot, fake, token, agentToken, session, workingCopyId, projectId, contentRevision, targetPath, approvalPath,
    get workspace() { return service.workspace; },
    request, targets, choose, render, comment, dispatch, postDispatch, statuses, execute,
    approval: (operation: Partial<SetArtboardApprovalInput> = {}) => {
      const input = { workingCopyId, artboardId: board, operationId: randomUUID(), expectedRevision: contentRevision,
        status: 'needs_rework', note: 'Review the synthetic approval note', ...operation } satisfies SetArtboardApprovalInput;
      return execute('design_set_artboard_approval', input).then(result => ({
        operation: input, result, request: { approvalOperation: input, expectedReviewRevision: result.reviewRevision },
      }));
    },
    materialize: (input: ApprovalCommentRequest) => request(approvalPath, input).then(response => jsonData(response, approvalCommentResultSchema)),
    control: () => service.controlListenerOrigin,
    preview: () => service.previewListenerOrigin,
    async restart(options?: Partial<ServiceOptions>) { await service.close(); service = await start(options); },
    async close() { try { await service.close(); } finally { await rm(root, { recursive: true, force: true }); } },
  };
}
