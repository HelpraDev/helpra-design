import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { z } from 'zod';
import { afterEach, expect, it, vi } from 'vitest';
import { agentTargetsSchema, agentDispatchSchema } from '../../src/contracts/agent-targets.js';
import { agentContractHeader, scopedAgentTargetsSchema } from '../../src/contracts/agent-delivery.js';
import { uiSessionHeader } from '../../src/contracts/ui-session.js';
import { alpha, beta } from '../fixtures/t3code.js';
import { fakeOrca } from '../fixtures/orca.js';
import { agentFixture, electron, jsonData } from './agent-harness.js';

let fixture: Awaited<ReturnType<typeof agentFixture>> | undefined;
afterEach(async () => { await fixture?.close(); fixture = undefined; });

it('delivers to two same-title threads and preserves the provider-confirmed queue across restart', async () => {
  const app = fixture = await agentFixture();
  expect((await app.targets()).selectedTarget).toBeNull();
  const a = await app.choose(alpha);
  const first = await app.comment('Send to the selected fixture thread');
  await Promise.all([app.dispatch(first, a), app.dispatch(first, a)]);
  await vi.waitFor(async () => expect((await app.statuses(first.thread.id))[0]?.dispatch.delivery).toMatchObject({
    phase: 'settled', status: 'accepted', externalMessageId: 't3-message-fixture', externalRunId: 't3-run-fixture',
  }));
  const b = await app.choose(beta);
  expect((await app.targets()).selectedTarget).toEqual(b);
  expect((await app.targets({ [uiSessionHeader]: randomUUID() })).selectedTarget).toBeNull();
  const next = await app.comment('Busy target receives a follow-up');
  await app.dispatch(next, b);
  await vi.waitFor(async () => expect((await app.statuses(next.thread.id))[0]?.dispatch.delivery).toMatchObject({
    phase: 'settled', status: 'queued', retryable: false, externalMessageId: 't3-message-fixture', externalRunId: 't3-run-fixture',
  }));
  await app.restart();
  expect((await app.dispatch(next, undefined, true)).dispatch).toMatchObject({
    attempt: 1, destination: b, delivery: { phase: 'settled', status: 'queued', retryable: false },
  });
  const legacy = await jsonData(await app.request('/api/working-copies/' + app.workingCopyId + '/comments/' + next.thread.id + '/dispatches', undefined, {}, false),
    z.array(z.strictObject({ messageId: z.string(), dispatch: agentDispatchSchema })));
  expect(legacy[0]?.dispatch.status).toBe('delivered');
  const sends = await app.fake.sends();
  expect(sends.map(item => item.id)).toEqual([alpha, beta]);
  expect(sends[0]?.body).toContain('Send to the selected fixture thread');
  expect(sends[1]?.body).toContain('Busy target receives a follow-up');
});

it('keeps a saved comment after a CLI preflight failure and concurrent retry uses its frozen target once', async () => {
  const app = fixture = await agentFixture();
  const a = await app.choose(alpha);
  const b = await app.choose(beta);
  await app.fake.configure({ readFailure: true });
  const saved = await app.comment('Recovery still delivers this exact note to A');
  await app.dispatch(saved, a);
  await vi.waitFor(async () => expect((await app.statuses(saved.thread.id))[0]?.dispatch.delivery).toEqual({
    phase: 'settled', status: 'failed', code: 'runtime_unavailable', retryable: true,
  }));
  expect(await app.fake.sends()).toEqual([]);
  expect((await app.postDispatch(saved, b, true)).status).toBe(409);
  await app.fake.configure();
  await Promise.all([app.dispatch(saved, undefined, true), app.dispatch(saved, undefined, true)]);
  await vi.waitFor(async () => expect((await app.statuses(saved.thread.id))[0]?.dispatch).toMatchObject({
    attempt: 2, destination: a, delivery: { status: 'accepted' },
  }));
  expect((await app.fake.sends()).map(item => item.id)).toEqual([alpha]);
  const list = await app.execute('design_list_comments', { workingCopyId: app.workingCopyId });
  expect(list.threads.map(item => item.thread.messages.length)).toEqual([1]);
});

it('fences a send whose CLI died after consuming stdin and makes replay and Retry safe', async () => {
  const app = fixture = await agentFixture();
  const destination = await app.choose(alpha);
  const saved = await app.comment('A possibly accepted message');
  await app.fake.configure({ sendMode: 'exit' });
  await app.dispatch(saved, destination);
  await vi.waitFor(async () => expect((await app.statuses(saved.thread.id))[0]?.dispatch.delivery).toEqual({
    phase: 'settled', status: 'unknown', code: 'delivery_unknown', retryable: false,
  }));
  await app.restart();
  await app.fake.configure();
  expect((await app.dispatch(saved, destination)).dispatch.attempt).toBe(1);
  expect((await app.dispatch(saved, undefined, true)).dispatch.attempt).toBe(1);
  expect(await app.fake.sends()).toHaveLength(1);
});

it('isolates project binding, validates strict protocol and requires a human session and origin', async () => {
  const app = fixture = await agentFixture();
  await app.fake.configure({ unbound: true });
  const first = await app.targets();
  expect(first.providers).toContainEqual({ providerId: 't3code', state: 'project_unbound', version: '0.1.13' });
  expect((await app.request(app.targetPath + '/t3code/bind', {
    threadId: alpha, expectedSelectionVersion: 0, command: 'wrong',
  })).status).toBe(400);
  expect((await app.request(app.targetPath, undefined, { Authorization: 'Bearer ' + app.agentToken })).status).toBe(403);
  expect((await app.request(app.targetPath, undefined, { [uiSessionHeader]: '' })).status).toBe(400);
  expect((await app.request(app.targetPath, undefined, { Origin: app.preview() })).status).toBe(403);
  expect((await fetch(app.preview() + app.targetPath)).status).toBe(404);
  expect((await app.request('/api/working-copies/unknown/agent-targets')).status).toBe(404);
  const body = { threadId: alpha, expectedSelectionVersion: 0 };
  const bound = await jsonData(await app.request(app.targetPath + '/t3code/bind', body), scopedAgentTargetsSchema);
  expect(bound.targets).toHaveLength(2);
  expect(bound.targets.every(item => item.project.match === 'bound')).toBe(true);
  expect(JSON.stringify(bound)).not.toContain(app.projectRoot);
  expect((await app.request(app.targetPath + '/t3code/bind', body)).status).toBe(409);
  expect((await app.targets({ [uiSessionHeader]: randomUUID() })).selectionState).toBe('none');
  expect((await app.request('/api/comments/unknown/dispatch-agent', { workingCopyId: app.workingCopyId, messageId: 'missing', retry: true },
    { [agentContractHeader]: '7' })).status).toBe(400);
});

it('preserves legacy Orca discovery and comment save when a configured CLI does not exist', async () => {
  const orca = fakeOrca();
  const app = fixture = await agentFixture({ orcaCommand: orca.run }, { T3_CLI_COMMAND: 'helpra-missing-cli-fixture' });
  Object.assign(orca.state, { workingCopyId: app.workingCopyId, origin: app.control(), active: true, agentOpen: true });
  const ua = { 'User-Agent': electron };
  const legacy = await jsonData(await app.request('/api/agent-targets', undefined, ua, false), agentTargetsSchema);
  expect(legacy.selectedIdeId).toBe('orca');
  const state = await app.targets(ua);
  expect(state.providers).toContainEqual({ providerId: 't3code', state: 'not_installed' });
  expect(state.selectedTarget?.providerId).toBe('orca');
  expect((await app.comment('Saved with CLI absent')).thread.messages).toHaveLength(1);
  expect(await app.fake.commands()).toHaveLength(0);
});

it('disables remote discovery by default and allows only explicit private same-host discovery', async () => {
  const app = fixture = await agentFixture();
  const remote = { bindHost: '127.0.0.1', controlOrigin: 'http://127.0.0.1:41230', previewOrigin: 'http://localhost:41231', allowPrivateHttp: true };
  const implicit = { ...app.fake.env, DESIGN_T3_ENABLED: undefined };
  await app.restart({ remote, t3Environment: implicit });
  expect((await app.targets()).providers.some(item => item.providerId === 't3code')).toBe(false);
  expect(await app.fake.commands()).toHaveLength(0);
  await app.restart({ remote });
  expect((await app.targets()).targets).toHaveLength(2);
  expect((await app.request(app.targetPath, undefined, { Authorization: '' })).status).toBe(401);
  expect((await app.request(app.targetPath, undefined, { Authorization: 'Bearer ' + app.agentToken })).status).toBe(403);
  const [command] = await app.fake.commands();
  expect(command && await realpath(command.cwd)).toBe(await realpath(app.projectRoot));
});
