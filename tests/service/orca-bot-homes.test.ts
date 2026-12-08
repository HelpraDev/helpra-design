import { createHash, randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { z } from 'zod';
import { agentDeliveryReceiptSchema, scopedAgentTargetsSchema } from '../../src/contracts/agent-delivery.js';
import { agentDispatchSchema, agentTargetsSchema } from '../../src/contracts/agent-targets.js';
import { sessionIdeHeader, t3ThreadRef } from '../../src/contracts/agent-providers.js';
import { canvasTaskPath } from '../../src/contracts/canvas-task.js';
import { keyOfTarget } from '../../src/shared/agent-dispatch.js';
import { discoverExternalOrca, readOrcaDesktop, readOrcaTargets } from '../../src/service/agent/orca.js';
import { orcaWorktreeInstance } from '../../src/service/agent/orca-editor-tabs.js';
import { DispatchReceipts } from '../../src/service/agent/receipts.js';
import { AgentTargetPreferences } from '../../src/service/agent/target-preferences.js';
import { botSession } from '../fixtures/multi-orca.js';
import { designer, frontend, orcaBotHomesFixture, pd, replacementPd } from '../fixtures/orca-bot-homes.js';
import { uiSessionHeader } from '../../src/contracts/ui-session.js';
import { agentFixture, electron, jsonData } from './agent-harness.js';

const headers = { 'User-Agent': electron, 'Cache-Control': 'no-cache' };
const receipt = z.object({ dispatch: agentDeliveryReceiptSchema });

async function setup() {
  const orca = orcaBotHomesFixture();
  const fx = await agentFixture({ orcaCommand: orca.run }, { DESIGN_T3_ENABLED: '0' });
  Object.assign(orca.state, { origin: fx.control(), copy: fx.workingCopyId });
  return { fx, orca };
}

test('joins open top-level panes to the active roster alongside the scoped Home and terminal', async () => {
  const { fx, orca } = await setup();
  try {
    const initial = await fx.targets(headers);
    expect(initial.targets.map(target => [target.label, target.project.match])).toEqual([
      [pd + ' · Home', 'exact'],
      [designer + ' · Home', 'unknown'],
      [designer + ' · Design review', 'unknown'],
      [frontend + ' · Home', 'unknown'],
      [frontend + ' · Token handoff', 'unknown'],
      [frontend + ' · Chat', 'unknown'],
    ]);
    expect(initial.selectedTarget?.targetRef).toBe(botSession('pd-home'));
    expect(initial.targets.find(target => target.targetRef === botSession('designer-review'))?.state).toBe('busy');
    expect(initial.targets.every(target => target.selectable)).toBe(true);
    expect(orca.reads.map(args => args.join(' ')).sort()).toEqual([designer, frontend, pd].map(bot => 'bot chats --bot ' + bot + ' --json').sort());

    orca.state.projectAgent = true;
    const withTerminal = await fx.targets(headers);
    expect(withTerminal.targets[0]).toMatchObject({ targetRef: 'term_review', project: { match: 'exact' } });
    expect(withTerminal.targets.slice(1)).toEqual(initial.targets);
    expect(withTerminal.selectedTarget).toBeNull();

    orca.state.editorLoaded = false;
    expect(await fx.targets(headers)).toMatchObject({ targets: [], selectedTarget: null });
  } finally { await fx.close(); }
});

test.each(['closed', 'removed', 'other copy'])('dispatch revalidates an explicitly chosen bot chat when it is %s', async change => {
  const { fx, orca } = await setup();
  try {
    const initial = await fx.targets(headers);
    const chosen = initial.targets.find(target => target.targetRef === botSession('designer-review'));
    if (!chosen) throw new Error('The picker did not discover the named Designer chat');
    const destination = keyOfTarget(chosen);
    const dispatch = async () => {
      const saved = await fx.comment('A change for the named Designer chat');
      await jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent', { ...saved.input, destination }, headers), receipt);
      return saved.thread.id;
    };
    const settle = (threadId: string, outcome: object) => vi.waitFor(async () => {
      expect((await fx.statuses(threadId))[0]?.dispatch.delivery).toMatchObject({ phase: 'settled', ...outcome });
    });

    await settle(await dispatch(), { status: 'failed', code: 'target_unavailable' });
    expect(orca.sent).toEqual([]);
    const selected = await fx.request(fx.targetPath + '/select', {
      destination, expectedSelectionVersion: initial.selectionVersion,
    }, headers);
    expect(await jsonData(selected, scopedAgentTargetsSchema)).toMatchObject({ selectedTarget: destination, selectionState: 'selected' });
    orca.reads.length = 0;
    await settle(await dispatch(), { status: 'accepted' });
    expect(orca.reads).toEqual([['bot', 'chats', '--bot', designer, '--json']]);
    expect(orca.sent.map(args => args.slice(4, 8))).toEqual([['--to', 'bot:' + designer, '--chat', 'designer-review']]);

    if (change === 'closed') orca.state.designerClosed = true;
    else if (change === 'removed') orca.state.designerRemoved = true;
    else orca.state.designerMoved = true;
    await settle(await dispatch(), { status: 'failed', code: 'target_unavailable' });
    expect(orca.sent).toHaveLength(1);
    expect(await fx.targets(headers)).toMatchObject({ selectedTarget: destination, selectionState: 'stale' });
  } finally { await fx.close(); }
});

test.each(['error', 'malformed'])('an optional %s roster preserves the verified Home and healthy bots', async fault => {
  const { fx, orca } = await setup();
  try {
    orca.state.frontendFault = fault;
    const data = await fx.targets(headers);
    expect(data.providers).toContainEqual({ providerId: 'orca', state: 'ready' });
    expect(data).toMatchObject({ selectionState: 'default', selectedTarget: { targetRef: botSession('pd-home') } });
    expect(data.targets.map(({ label }) => label)).toEqual([pd + ' · Home', designer + ' · Home', designer + ' · Design review']);
    if (!data.selectedTarget) throw new Error('Missing PD default');
    const saved = await fx.comment('Only check the verified Home before sending');
    orca.reads.length = 0;
    await jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent',
      { ...saved.input, destination: data.selectedTarget }, headers), receipt);
    await vi.waitFor(() => expect(orca.sent).toHaveLength(1));
    expect(orca.reads).toEqual([['bot', 'chats', '--bot', pd, '--json'], ['bot', 'chats', '--bot', pd, '--json']]);
  } finally { await fx.close(); }
});

test('an optional timed-out roster preserves completed scoped and healthy bot checks', async () => {
  const orca = orcaBotHomesFixture();
  Object.assign(orca.state, { origin: 'http://localhost:4310', copy: 'test-copy', frontendHung: true });
  const desktop = await readOrcaDesktop(orca.run);
  if (!desktop) throw new Error('Missing Orca desktop');
  const result = await readOrcaTargets(orca.run, orca.state.origin, desktop, { timeoutMs: 50, workingCopyId: orca.state.copy });
  expect(result.complete).toBe(true);
  expect(result.targets.map(target => target.label)).toEqual([pd + ' · Home', designer + ' · Home', designer + ' · Design review']);
});

test('a selected terminal is verified by its handle without reading bot rosters', async () => {
  const { fx, orca } = await setup();
  try {
    orca.state.projectAgent = true;
    const data = await fx.targets(headers);
    const target = data.targets.find(item => item.targetRef === 'term_review');
    if (!target) throw new Error('Missing verified terminal');
    const destination = keyOfTarget(target);
    await jsonData(await fx.request(fx.targetPath + '/select', { destination, expectedSelectionVersion: data.selectionVersion }, headers),
      scopedAgentTargetsSchema);
    const saved = await fx.comment('Only verify the selected terminal');
    orca.reads.length = 0;
    await jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent',
      { ...saved.input, destination }, headers), receipt);
    await vi.waitFor(() => expect(orca.sent).toHaveLength(1));
    expect(orca.reads).toEqual([]);
    expect(orca.sent[0]?.slice(4, 7)).toEqual(['--to', 'term_review', '--type']);
  } finally { await fx.close(); }
});

test('pool and comment defaults revalidate current topology before any new target listing', async () => {
  const { fx, orca } = await setup();
  try {
    const { selectedTarget: destination, selectionVersion } = await fx.targets(headers);
    if (!destination) throw new Error('Missing Home default');
    const pool = async () => {
      const saved = await fx.comment('Pool for the observed Home default');
      orca.reads.length = 0;
      return fx.request('/api/working-copies/' + fx.workingCopyId + '/canvas-tasks', {
        operationId: randomUUID(), expectedRevision: fx.contentRevision, canvasId: 'canvas-landing', destination,
        threads: [{ threadId: saved.thread.id, expectedThreadVersion: saved.thread.threadVersion }],
      }, headers);
    };
    expect((await jsonData(await pool(), receipt)).dispatch.delivery).toMatchObject({ status: 'accepted' });
    expect(orca.reads).toEqual([['bot', 'chats', '--bot', pd, '--json'], ['bot', 'chats', '--bot', pd, '--json']]);
    orca.state.projectAgent = true;
    expect((await pool()).status).toBe(503);
    expect(orca.reads).toEqual([['bot', 'chats', '--bot', pd, '--json']]);
    const saved = await fx.comment('Comment for the old automatic default');
    orca.reads.length = 0;
    await jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent', { ...saved.input, destination }, headers), receipt);
    await vi.waitFor(async () => expect((await fx.statuses(saved.thread.id))[0]?.dispatch.delivery)
      .toMatchObject({ phase: 'settled', status: 'failed', code: 'target_unavailable' }));
    expect(orca.reads).toEqual([['bot', 'chats', '--bot', pd, '--json']]);
    expect(orca.sent).toHaveLength(1);
    expect((await fx.targets(headers)).selectedTarget).toBeNull();
    await jsonData(await fx.request(fx.targetPath + '/select', { destination, expectedSelectionVersion: selectionVersion }, headers),
      scopedAgentTargetsSchema);
    expect((await jsonData(await pool(), receipt)).dispatch.delivery).toMatchObject({ status: 'accepted' });
    expect(orca.sent).toHaveLength(2);
  } finally { await fx.close(); }
});

test.each([
  ['cleared preference', 'CLI'], ['saved T3 thread', 'CLI'],
  ['cleared preference', 'native'], ['saved T3 thread', 'native'],
] as const)('a %s leaves %s comment and pool sends on the fresh default gate', async (previous, transport) => {
  const { fx, orca } = await setup();
  try {
    const activeHeaders = { ...headers, [sessionIdeHeader]: 'orca' };
    const listed = await fx.targets(activeHeaders);
    if (!listed.selectedTarget) throw new Error('Missing default Orca mailbox');
    const destination = transport === 'CLI' ? listed.selectedTarget : {
      providerId: 'host', instanceId: 'orca-host', targetRef: listed.selectedTarget.targetRef,
    };
    await jsonData(await fx.request(fx.targetPath + '/select',
      { destination, expectedSelectionVersion: listed.selectionVersion }, activeHeaders), scopedAgentTargetsSchema);
    const preferences = new AgentTargetPreferences(fx.stateDir);
    const session = createHash('sha256').update('local\0').update(fx.session).digest('hex');
    await preferences.change(session, fx.workingCopyId, listed.selectionVersion + 1, current => ({
      ...current, previous: current.selected ? [current.selected] : [],
      selected: previous === 'saved T3 thread' ? {
        key: { providerId: 't3code', instanceId: 'fixture-t3', targetRef: t3ThreadRef('saved-thread') },
        label: 'Saved T3 thread', identity: { projectId: 'fixture-t3-project', createdAt: new Date().toISOString() },
      } : undefined,
    }));
    expect(await fx.targets(activeHeaders)).toMatchObject({ selectionState: 'default', selectedTarget: listed.selectedTarget });
    const pool = async () => {
      const saved = await fx.comment('Deliver the current automatic Orca pool');
      return fx.request(canvasTaskPath(fx.workingCopyId), {
        operationId: randomUUID(), expectedRevision: fx.contentRevision, canvasId: 'canvas-landing', destination,
        threads: [{ threadId: saved.thread.id, expectedThreadVersion: saved.thread.threadVersion }],
      }, activeHeaders);
    };
    expect((await pool()).status).toBe(200);
    const sentWithNoCompetitor = orca.sent.length;
    orca.state.projectAgent = true;
    const saved = await fx.comment('Recheck the default before sending this comment');
    const response = await jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent',
      { ...saved.input, destination }, activeHeaders), receipt.extend({ payload: z.unknown().optional() }));
    expect(response.payload).toBeUndefined();
    await vi.waitFor(async () => expect((await fx.statuses(saved.thread.id))[0]?.dispatch.delivery)
      .toMatchObject({ phase: 'settled', status: 'failed', code: 'target_unavailable' }));
    expect((await pool()).status).toBe(503);
    expect(orca.sent).toHaveLength(sentWithNoCompetitor);
  } finally { await fx.close(); }
});

test.each(['closed', 'unknown', 'failed', 'conflicting session', 'conflicting pane', 'conflicting terminal', 'multiple placements'] as const)(
  'listing and sends agree when the competing exact pane is %s', async competition => {
  const { fx, orca } = await setup();
  try {
    const { selectedTarget: destination } = await fx.targets(headers);
    if (!destination) throw new Error('Missing Home default');
    orca.state.projectChat = competition;
    const comment = await fx.comment('Review with the current Home default');
    const { dispatch } = await jsonData(await fx.request('/api/comments/' + comment.thread.id + '/dispatch-agent',
      { ...comment.input, destination }, headers), receipt);
    const batch = await fx.comment('Include this separate item in the batch');
    const pooled = await fx.request(canvasTaskPath(fx.workingCopyId), {
      operationId: randomUUID(), expectedRevision: fx.contentRevision, canvasId: 'canvas-landing', destination,
      threads: [{ threadId: batch.thread.id, expectedThreadVersion: batch.thread.threadVersion }],
    }, headers);
    const listing = await fx.targets(headers);
    if (competition === 'closed') {
      expect(listing).toMatchObject({ selectionState: 'default', selectedTarget: destination });
      expect((await jsonData(pooled, receipt)).dispatch.delivery).toMatchObject({ status: 'accepted' });
      await vi.waitFor(async () => expect((await fx.statuses(comment.thread.id))[0]?.dispatch).toMatchObject({
        dispatchId: dispatch.dispatchId, delivery: { phase: 'settled', status: 'accepted' },
      }));
      expect(orca.sent.map(args => args.slice(4, 8))).toEqual([
        ['--to', 'bot:' + pd, '--chat', 'pd-home'], ['--to', 'bot:' + pd, '--chat', 'pd-home'],
      ]);
    } else {
      expect(listing).toMatchObject({ selectionState: 'none', selectedTarget: null,
        providers: expect.arrayContaining([{ providerId: 'orca', state: 'discovery_failed' }]) });
      expect(pooled.status).toBe(503);
      await vi.waitFor(async () => expect((await fx.statuses(comment.thread.id))[0]?.dispatch.delivery)
        .toMatchObject({ phase: 'settled', status: 'failed', code: 'target_unavailable' }));
      expect(orca.sent).toEqual([]);
    }
  } finally { await fx.close(); }
});

test.each(['terminals', 'desktop'] as const)('partial %s topology blocks automatic CLI comment and pool routes', async partial => {
  const { fx, orca } = await setup();
  try {
    const { selectedTarget: destination, selectionVersion } = await fx.targets(headers);
    if (!destination) throw new Error('Missing Home default');
    const comment = await fx.comment('Send only when the automatic topology is complete');
    const batch = await fx.comment('Hold this batch while the topology is partial');
    const dispatch = (retry = false) => fx.request('/api/comments/' + comment.thread.id + '/dispatch-agent',
      { ...comment.input, destination, retry }, headers);
    const pool = () => fx.request(canvasTaskPath(fx.workingCopyId), {
      operationId: randomUUID(), expectedRevision: fx.contentRevision, canvasId: 'canvas-landing', destination,
      threads: [{ threadId: batch.thread.id, expectedThreadVersion: batch.thread.threadVersion }],
    }, headers);
    orca.state.partial = partial;
    await jsonData(await dispatch(), receipt);
    await vi.waitFor(async () => expect((await fx.statuses(comment.thread.id))[0]?.dispatch.delivery)
      .toMatchObject({ phase: 'settled', status: 'failed', code: 'target_unavailable' }));
    expect((await pool()).status).toBe(503);
    const listing = await fx.targets(headers);
    expect(listing).toMatchObject({ selectionState: 'none', selectedTarget: null,
      providers: expect.arrayContaining([{ providerId: 'orca', state: 'discovery_failed' }]),
      targets: expect.arrayContaining([expect.objectContaining({ ...destination, selectable: true })]) });
    expect(orca.sent).toEqual([]);
    const chosen = await fx.request(fx.targetPath + '/select', { destination, expectedSelectionVersion: selectionVersion }, headers);
    expect((await jsonData(chosen, scopedAgentTargetsSchema)).selectionState).toBe('selected');
    await jsonData(await dispatch(true), receipt);
    await vi.waitFor(async () => expect((await fx.statuses(comment.thread.id))[0]?.dispatch.delivery)
      .toMatchObject({ phase: 'settled', status: 'accepted' }));
    expect((await jsonData(await pool(), receipt)).dispatch.delivery).toMatchObject({ status: 'accepted' });
    expect(orca.sent).toHaveLength(2);
  } finally { await fx.close(); }
});

test.each(['error', 'malformed', 'timeout'])('an unbound editor roster with %s cannot invalidate exact Home', async fault => {
  const orca = orcaBotHomesFixture();
  Object.assign(orca.state, { origin: 'http://localhost:4310', copy: 'test-copy', frontendUnbound: true,
    frontendFault: fault, frontendHung: fault === 'timeout' });
  const desktop = await readOrcaDesktop(orca.run);
  if (!desktop) throw new Error('Missing Orca desktop');
  const result = await readOrcaTargets(orca.run, orca.state.origin, desktop, { timeoutMs: 80, workingCopyId: orca.state.copy });
  expect(result.complete).toBe(true);
  expect(result.targets.map(target => target.label)).toEqual([pd + ' · Home', designer + ' · Home', designer + ' · Design review']);
  expect(result.targets[0]?.editorCopy).toBe(orca.state.copy);
  expect(orca.reads.filter(args => args[3] === frontend)).toEqual([['bot', 'chats', '--bot', frontend, '--json']]);
});

test('a suspended foreign binding vetoes a loaded local tab in both local and personal bridge discovery', async () => {
  const orca = orcaBotHomesFixture();
  Object.assign(orca.state, { origin: 'http://localhost:4310', copy: 'test-copy', designerScoped: true, designerSuspendedForeign: true });
  const desktop = await readOrcaDesktop(orca.run);
  if (!desktop) throw new Error('Missing Orca desktop');
  const result = await readOrcaTargets(orca.run, orca.state.origin, desktop, { timeoutMs: 1000, workingCopyId: orca.state.copy });
  expect(result.complete).toBe(true);
  expect(result.targets.some(target => target.label?.startsWith(designer))).toBe(false);
  const external = await discoverExternalOrca(orca.run, orca.state.origin);
  expect(external.rows.map(row => row.active.label)).toEqual([pd + ' · Home']);
  expect(orca.reads.some(args => args[3] === designer)).toBe(false);
});

test('a linked workspace cannot downgrade a closed bot pane to standalone mail', async () => {
  const { fx, orca } = await setup();
  try {
    Object.assign(orca.state, { designerScoped: true, designerLinked: true, designerClosed: true });
    const initial = await fx.targets(headers);
    const targetRef = botSession('designer-review');
    expect(initial.targets.find(target => target.targetRef === targetRef)).toBeUndefined();
    const saved = await fx.comment('Reject the lingering closed chat pane');
    const dispatch = await jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent',
      { ...saved.input, ideId: 'orca', targetRef }, headers, false), z.object({ dispatch: agentDispatchSchema }));
    expect(dispatch.dispatch).toMatchObject({ status: 'failed', errorCode: 'agent_unavailable' });
    expect(orca.sent).toEqual([]);
    expect(orca.shown).toEqual([]);
  } finally { await fx.close(); }
});

test('a canonical alias carries the saved bot identity even if the desktop drops its bot metadata', async () => {
  const { fx, orca } = await setup();
  try {
    Object.assign(orca.state, { designerScoped: true, designerLinked: true });
    const first = await fx.targets(headers);
    const exact = first.targets.find(target => target.targetRef === botSession('designer-review'));
    if (!exact) throw new Error('Missing exact Designer chat');
    const canonical = keyOfTarget(exact);
    const legacy = { ...canonical, instanceId: 'orca' };
    const selected = await jsonData(await fx.request(fx.targetPath + '/select',
      { destination: legacy, expectedSelectionVersion: first.selectionVersion }, headers), scopedAgentTargetsSchema);
    expect(selected.selectedTarget).toEqual(canonical);
    const dispatch = async () => {
      const saved = await fx.comment('Dispatch using the canonical alias');
      return (await jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent',
        { ...saved.input, destination: canonical }, headers), receipt)).dispatch.dispatchId;
    };
    const receipts = new DispatchReceipts(fx.stateDir);
    const confirmed = await dispatch();
    const identity = { orcaBotChat: { bot: designer, chatId: 'designer-review' } };
    await vi.waitFor(async () => expect((await receipts.read())[confirmed]).toMatchObject({
      status: 'delivered', connector: { key: canonical, identity },
    }));
    orca.state.designerDisowned = true;
    const rejected = await dispatch();
    await vi.waitFor(async () => expect((await receipts.read())[rejected]).toMatchObject({
      status: 'failed', connector: { key: canonical, identity },
    }));
    expect(orca.sent.map(args => args.slice(4, 8))).toEqual([['--to', 'bot:' + designer, '--chat', 'designer-review']]);
    expect(orca.shown).toEqual([]);
  } finally { await fx.close(); }
});

test('an explicit V1 bot send proves the recipient once and journals its route', async () => {
  const { fx, orca } = await setup();
  try {
    const saved = await fx.comment('Send an explicit legacy handoff');
    const result = await jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent',
      { ...saved.input, ideId: 'orca', targetRef: botSession('designer-review') }, headers, false), z.object({ dispatch: agentDispatchSchema }));
    const receipts = new DispatchReceipts(fx.stateDir);
    await vi.waitFor(async () => expect((await receipts.read())[result.dispatch.dispatchId]).toMatchObject({
      status: 'delivered', orcaBotChat: { bot: designer, chatId: 'designer-review' },
    }));
    expect(orca.reads).toEqual([['bot', 'chats', '--bot', designer, '--json']]);
    expect(orca.sent[0]?.slice(4, 8)).toEqual(['--to', 'bot:' + designer, '--chat', 'designer-review']);
  } finally { await fx.close(); }
});

test.each(['V1 listing', 'no listing'] as const)('an unproven V1 receipt from %s cannot retry through a generic session', async source => {
  const { fx, orca } = await setup();
  try {
    const ref = botSession('pd-home');
    orca.state.pdActive = true;
    const desktop = await readOrcaDesktop(orca.run);
    const worktree = desktop?.worktrees.find(item => item.bot === pd);
    if (!worktree) throw new Error('Missing Home worktree');
    if (source === 'V1 listing') {
      const available = await jsonData(await fx.request('/api/agent-targets', undefined, headers, false), agentTargetsSchema);
      expect(available.activeIdeTargets).toContainEqual(expect.objectContaining({ currentAgent: expect.objectContaining({ targetRef: ref }) }));
    }
    orca.state.pdRosterFailed = true;
    const saved = await fx.comment('Keep the original bot route across a failed V1 verification');
    const path = '/api/comments/' + saved.thread.id + '/dispatch-agent';
    const request = { ...saved.input, ideId: 'orca', targetRef: ref };
    const first = (await jsonData(await fx.request(path, request, headers, false), z.object({ dispatch: agentDispatchSchema }))).dispatch;
    const receipts = new DispatchReceipts(fx.stateDir);
    const pinned = await receipts.read().then(rows => rows[first.dispatchId]);
    const route = { orcaWorktree: orcaWorktreeInstance(worktree.worktreeId, fx.workingCopyId), orcaRecipientProof: 'unproven' };
    expect(pinned).toMatchObject({ ...route, started: false, status: 'failed' });
    expect(pinned?.orcaBotChat).toEqual(source === 'V1 listing' ? { bot: pd, chatId: 'pd-home' } : undefined);

    orca.state.pdDisowned = true;
    await jsonData(await fx.request(path, { ...request, retry: true }, headers, false), z.object({ dispatch: agentDispatchSchema }));
    await vi.waitFor(async () => expect((await receipts.read())[first.dispatchId]).toMatchObject({ ...route, attempt: 2, started: false, status: 'failed' }));
    await jsonData(await fx.request(path, { ...saved.input, retry: true }, headers), receipt);
    await vi.waitFor(async () => {
      const retried = (await receipts.read())[first.dispatchId];
      expect(retried).toMatchObject({ ...route, attempt: 3, started: false, status: 'failed',
        connector: { delivery: { status: 'failed', code: 'target_unavailable' } } });
      expect(retried?.connector?.identity).toEqual(pinned?.orcaBotChat && { orcaBotChat: pinned.orcaBotChat });
    });
    expect(orca.sent).toEqual([]);
    expect(orca.shown).not.toContain(ref);
  } finally { await fx.close(); }
});

test.each(['picker restores first', 'dispatch restores first', 'roster fails', 'only a generic session matches'] as const)(
  'an identity-less legacy preference needs an exact bot proof when %s', async mode => {
  const { fx, orca } = await setup();
  try {
    const targetRef = botSession('pd-home');
    const destination = { providerId: 'orca' as const, instanceId: 'orca', targetRef };
    const preferences = new AgentTargetPreferences(fx.stateDir);
    const session = createHash('sha256').update('local\0').update(fx.session).digest('hex');
    const selected = { key: destination, label: 'Old Product Desk preference' };
    const readPreference = () => preferences.read(session, fx.workingCopyId);
    await preferences.change(session, fx.workingCopyId, 0, current => ({ ...current, selected }));
    const worktree = (await readOrcaDesktop(orca.run))?.worktrees.find(item => item.bot === pd);
    if (!worktree) throw new Error('Missing Home worktree');
    const canonical = { ...destination, instanceId: orcaWorktreeInstance(worktree.worktreeId, fx.workingCopyId) };
    const chat = { bot: pd, chatId: 'pd-home' };
    const receipts = new DispatchReceipts(fx.stateDir);
    const submit = async (saved: Awaited<ReturnType<typeof fx.comment>>, key = destination, retry = false) =>
      jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent',
        { ...saved.input, destination: key, retry }, headers), receipt);
    if (mode === 'picker restores first') {
      expect(await fx.targets(headers)).toMatchObject({ selectedTarget: canonical, selectionState: 'selected', selectionVersion: 2 });
    }
    if (mode === 'roster fails') orca.state.pdRosterFailed = true;
    if (mode === 'only a generic session matches') {
      orca.state.pdDisowned = true;
      expect(await fx.targets(headers)).toMatchObject({ selectedTarget: destination, selectionState: 'stale', selectionVersion: 1 });
    }
    const saved = await fx.comment('Use the address that this legacy preference actually identifies');
    const { dispatch } = await submit(saved);
    const record = () => receipts.read().then(rows => rows[dispatch.dispatchId]);
    if (mode.endsWith('restores first')) {
      await vi.waitFor(async () => expect(await record()).toMatchObject({
        status: 'delivered', orcaRecipientProof: 'bot-chat', orcaBotChat: chat, orcaWorktree: canonical.instanceId,
      }));
      expect(await readPreference()).toMatchObject({ selected: { key: canonical, identity: { orcaBotChat: chat } } });
      expect(orca.sent.map(args => args.slice(4, 8))).toEqual([['--to', 'bot:' + pd, '--chat', chat.chatId]]);
    } else {
      await vi.waitFor(async () => expect(await record()).toMatchObject({
        status: 'failed', started: false, orcaRecipientProof: 'unproven',
      }));
      expect(await readPreference()).toMatchObject({ selected, version: 1 });
      Object.assign(orca.state, { pdRosterFailed: false, pdDisowned: true });
      await submit(saved, destination, true);
      await vi.waitFor(async () => expect(await record()).toMatchObject({
        attempt: mode === 'roster fails' ? 2 : 1, status: 'failed', started: false, orcaRecipientProof: 'unproven',
      }));
      expect(orca.sent).toEqual([]);
      if (mode === 'only a generic session matches') {
        const restored = await fx.request(fx.targetPath + '/select', {
          destination: canonical, expectedSelectionVersion: 1, restoreLegacyOrca: true,
        }, headers);
        expect(restored.status).toBe(503);
        expect((await readPreference()).selected).toEqual(selected);
        expect(await jsonData(await fx.request(fx.targetPath + '/select', {
          destination: canonical, expectedSelectionVersion: 1,
        }, headers), scopedAgentTargetsSchema)).toMatchObject({ selectionState: 'selected', selectedTarget: canonical });
        expect((await readPreference()).selected?.identity).toEqual({ orcaStandalone: true });
        const newComment = await fx.comment('Deliver to the freshly selected standalone session');
        const fresh = (await submit(newComment, canonical)).dispatch;
        await vi.waitFor(async () => expect((await receipts.read())[fresh.dispatchId]).toMatchObject({
          status: 'delivered', orcaRecipientProof: 'standalone',
        }));
        expect(orca.sent.map(args => args.slice(4, 7))).toEqual([['--to', targetRef, '--type']]);
      }
    }
  } finally { await fx.close(); }
});

test('a verified V2 Orca alias pins a worktree before sending and rejects a moved bot home on retry', async () => {
  const { fx, orca } = await setup();
  try {
    const { selectedTarget: canonical, selectionVersion } = await fx.targets(headers);
    if (!canonical) throw new Error('Missing original scoped Home');
    const destination = { ...canonical, instanceId: 'orca' };
    const preferences = new AgentTargetPreferences(fx.stateDir);
    const session = createHash('sha256').update('local\0').update(fx.session).digest('hex');
    const chat = { bot: pd, chatId: 'pd-home' };
    await preferences.change(session, fx.workingCopyId, selectionVersion, current => ({ ...current,
      selected: { key: destination, label: pd, identity: { orcaBotChat: chat } } }));
    const saved = await fx.comment('Pin this bot mail to the verified worktree');
    const path = '/api/comments/' + saved.thread.id + '/dispatch-agent';
    orca.state.sendRejected = true;
    const { dispatch } = await jsonData(await fx.request(path, { ...saved.input, destination }, headers), receipt);
    const receipts = new DispatchReceipts(fx.stateDir);
    const route = { orcaWorktree: canonical.instanceId, orcaBotChat: chat };
    await vi.waitFor(async () => expect((await receipts.read())[dispatch.dispatchId]).toMatchObject({
      ...route, attempt: 1, started: true, status: 'failed', connector: { key: canonical },
    }));
    Object.assign(orca.state, { pdRelocated: true, pdEditorMissing: true, sendRejected: false });
    const { dispatch: retry } = await jsonData(await fx.request(path, { ...saved.input, destination, retry: true }, headers), receipt);
    expect(retry.destination).toEqual(canonical);
    await vi.waitFor(async () => expect((await receipts.read())[dispatch.dispatchId]).toMatchObject({
      ...route, attempt: 2, started: false, status: 'failed',
    }));
    expect(orca.sent.map(args => args.slice(4, 8))).toEqual([['--to', 'bot:' + pd, '--chat', chat.chatId]]);
  } finally { await fx.close(); }
});

test.each([1, 2] as const)('delayed V%s sends verify an identity-less historical bot without promoting it', async version => {
  const { fx, orca } = await setup();
  try {
    const home = { providerId: 'orca' as const, instanceId: 'orca', targetRef: botSession('pd-home') };
    const preferences = new AgentTargetPreferences(fx.stateDir);
    const session = createHash('sha256').update('local\0').update(fx.session).digest('hex');
    const readPreference = () => preferences.read(session, fx.workingCopyId);
    await preferences.change(session, fx.workingCopyId, 0, current => ({
      ...current, selected: { key: home, label: 'Original Home' },
    }));
    orca.state.designerScoped = true;
    const desktop = await readOrcaDesktop(orca.run);
    const pdWorktree = desktop?.worktrees.find(item => item.bot === pd);
    const designerWorktree = desktop?.worktrees.find(item => item.bot === designer);
    if (!pdWorktree || !designerWorktree) throw new Error('Missing scoped bots');
    const chosen = { ...home, targetRef: botSession('designer-review'), instanceId: orcaWorktreeInstance(designerWorktree.worktreeId, fx.workingCopyId) };
    await jsonData(await fx.request(fx.targetPath + '/select', { destination: chosen, expectedSelectionVersion: 1 }, headers), scopedAgentTargetsSchema);
    const before = await readPreference();
    const send = async () => {
      const saved = await fx.comment('Delayed comment for the originally selected bot');
      const path = '/api/comments/' + saved.thread.id + '/dispatch-agent';
      if (version === 1) return (await jsonData(await fx.request(path,
        { ...saved.input, ideId: 'orca', targetRef: home.targetRef }, headers, false), z.object({ dispatch: agentDispatchSchema }))).dispatch.dispatchId;
      return (await jsonData(await fx.request(path, { ...saved.input, destination: home }, headers), receipt)).dispatch.dispatchId;
    };
    const receipts = new DispatchReceipts(fx.stateDir);
    orca.state.pdDisowned = true;
    const rejected = await send();
    await vi.waitFor(async () => expect((await receipts.read())[rejected]).toMatchObject({
      status: 'failed', started: false, orcaRecipientProof: 'unproven',
    }));
    expect(orca.sent).toEqual([]);
    orca.state.pdDisowned = false;
    const delivered = await send();
    await vi.waitFor(async () => expect((await receipts.read())[delivered]).toMatchObject({
      status: 'delivered', orcaBotChat: { bot: pd, chatId: 'pd-home' },
      orcaWorktree: orcaWorktreeInstance(pdWorktree.worktreeId, fx.workingCopyId),
    }));
    expect(orca.sent.map(args => args.slice(4, 8))).toEqual([['--to', 'bot:' + pd, '--chat', 'pd-home']]);
    expect(await readPreference()).toEqual(before);
  } finally { await fx.close(); }
});

test.each([
  [1, 'scoped', 'identity-less'], [2, 'scoped', 'identity-less'],
  [1, 'legacy', 'identity-less'], [2, 'legacy', 'identity-less'],
  [1, 'scoped', 'contradictory'], [2, 'scoped', 'contradictory'],
] as const)('a V%s send protects the positively observed %s bot with a %s historical choice', async (version, observation, history) => {
  const { fx, orca } = await setup();
  try {
    const targetRef = botSession('pd-home');
    const worktree = (await readOrcaDesktop(orca.run))?.worktrees.find(item => item.bot === pd);
    if (!worktree) throw new Error('Missing scoped Home');
    const destination = { providerId: 'orca' as const, instanceId: orcaWorktreeInstance(worktree.worktreeId, fx.workingCopyId), targetRef };
    const preferences = new AgentTargetPreferences(fx.stateDir);
    const session = createHash('sha256').update('local\0').update(fx.session).digest('hex');
    const conflicting = history === 'contradictory';
    await preferences.change(session, fx.workingCopyId, 0, current => ({
      ...current, previous: [{ key: destination, label: 'Old Home preference',
        identity: conflicting ? { orcaBotChat: { bot: replacementPd, chatId: 'pd-home' } } : undefined }],
    }));
    if (observation === 'scoped') expect(await fx.targets(headers)).toMatchObject({ selectedTarget: destination, selectionState: 'default' });
    else {
      orca.state.pdActive = true;
      const listed = await jsonData(await fx.request('/api/agent-targets', undefined, headers, false), agentTargetsSchema);
      expect(listed.activeIdeTargets).toContainEqual(expect.objectContaining({
        currentAgent: expect.objectContaining({ targetRef, agentName: pd + ' · Home' }),
      }));
    }
    orca.state.pdReplaced = true;
    const saved = await fx.comment('Keep the observed bot identity when a roster reuses the same chat ID');
    const path = '/api/comments/' + saved.thread.id + '/dispatch-agent';
    const send = async (retry = false) => version === 1
      ? jsonData(await fx.request(path, { ...saved.input, ideId: 'orca', targetRef, retry }, headers, false), z.object({ dispatch: agentDispatchSchema }))
      : jsonData(await fx.request(path, { ...saved.input, destination, retry }, headers), receipt);
    const result = await send();
    const receipts = new DispatchReceipts(fx.stateDir);
    const record = async () => (await receipts.read())[result.dispatch.dispatchId];
    await vi.waitFor(async () => expect(await record()).toMatchObject({
      status: 'failed', started: false, orcaWorktree: destination.instanceId,
    }));
    expect((await record())?.orcaBotChat).toEqual(conflicting ? undefined : { bot: pd, chatId: 'pd-home' });
    if (conflicting) {
      await send(true);
      expect(await record()).toMatchObject({ status: 'failed', started: false, orcaRecipientProof: 'unproven' });
    }
    expect(orca.sent).toEqual([]);
  } finally { await fx.close(); }
});

test('an implicit V1 send keeps its migrated saved Home when a different Home becomes the default', async () => {
  const { fx, orca } = await setup();
  try {
    const preferences = new AgentTargetPreferences(fx.stateDir);
    const session = createHash('sha256').update('local\0').update(fx.session).digest('hex');
    const home = { providerId: 'orca' as const, instanceId: 'orca', targetRef: botSession('pd-home') };
    await preferences.change(session, fx.workingCopyId, 0, current => ({ ...current, selected: { key: home, label: pd } }));
    const receipts = new DispatchReceipts(fx.stateDir);
    const send = async () => {
      const saved = await fx.comment('Send to the saved Home without a target argument');
      return (await jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent',
        { ...saved.input, ideId: 'orca' }, headers, false), z.object({ dispatch: agentDispatchSchema }))).dispatch.dispatchId;
    };
    const first = await send();
    await vi.waitFor(async () => expect((await receipts.read())[first]).toMatchObject({ status: 'delivered' }));
    const saved = await preferences.read(session, fx.workingCopyId);
    expect(saved.selected).toMatchObject({ identity: { orcaBotChat: { bot: pd, chatId: 'pd-home' } } });
    Object.assign(orca.state, { pdEditorMissing: true, designerScoped: true, designerHomeOnly: true });
    const blocked = await send();
    await vi.waitFor(async () => expect((await receipts.read())[blocked]).toMatchObject({
      status: 'failed', recipient: home.targetRef, orcaWorktree: saved.selected?.key.instanceId,
      orcaBotChat: { bot: pd, chatId: 'pd-home' },
    }));
    await preferences.change(session, fx.workingCopyId, saved.version, current => ({ ...current, selected: undefined }));
    const automatic = await send();
    await vi.waitFor(async () => expect((await receipts.read())[automatic]).toMatchObject({
      status: 'delivered', recipient: botSession('designer-home'),
    }));
    expect(orca.sent.map(args => args.slice(4, 8))).toEqual([
      ['--to', 'bot:' + pd, '--chat', 'pd-home'], ['--to', 'bot:' + designer, '--chat', 'designer-home'],
    ]);
  } finally { await fx.close(); }
});

test.each([1, 2] as const)('a delayed V%s send retains scoped bot proof after the default moves to another bot', async version => {
  const { fx, orca } = await setup();
  try {
    const { selectedTarget: destination } = await fx.targets(headers);
    if (!destination) throw new Error('Missing scoped PD Home');
    const saved = await fx.comment('Keep the original PD addressee after another default was observed');
    Object.assign(orca.state, { pdEditorMissing: true, designerScoped: true, designerHomeOnly: true });
    expect(await fx.targets(headers)).toMatchObject({ selectionState: 'default', selectedTarget: { targetRef: botSession('designer-home') } });
    Object.assign(orca.state, { pdEditorMissing: false, designerScoped: false, pdReplaced: true });
    const path = '/api/comments/' + saved.thread.id + '/dispatch-agent';
    const result = version === 1
      ? await jsonData(await fx.request(path, { ...saved.input, ideId: 'orca', targetRef: destination.targetRef }, headers, false),
          z.object({ dispatch: agentDispatchSchema }))
      : await jsonData(await fx.request(path, { ...saved.input, destination }, headers), receipt);
    const receipts = new DispatchReceipts(fx.stateDir);
    await vi.waitFor(async () => expect((await receipts.read())[result.dispatch.dispatchId]).toMatchObject({
      status: 'failed', started: false, orcaAutomatic: true,
      orcaWorktree: destination.instanceId, orcaBotChat: { bot: pd, chatId: 'pd-home' },
    }));
    expect(orca.sent).toEqual([]);
  } finally { await fx.close(); }
});

test.each([1, 2] as const)('native V%s requires the legacy observed bot identity and a matching exact worktree', async version => {
  const { fx, orca } = await setup();
  try {
    orca.state.pdActive = true;
    const targetRef = botSession('pd-home');
    const destination = { providerId: 'host', instanceId: 'orca-host', targetRef };
    const legacy = await jsonData(await fx.request('/api/agent-targets', undefined, headers, false), agentTargetsSchema);
    expect(legacy.activeIdeTargets).toContainEqual(expect.objectContaining({
      currentAgent: expect.objectContaining({ targetRef, agentName: pd + ' · Home' }),
    }));
    const send = async () => {
      const saved = await fx.comment('Send only to the native bot seen in legacy discovery');
      const path = '/api/comments/' + saved.thread.id + '/dispatch-agent';
      const payload = z.object({ targetAgentId: z.string() }).passthrough().optional();
      return version === 1
        ? jsonData(await fx.request(path, { ...saved.input, hostTarget: targetRef, hostKind: 'orca' }, headers, false),
            z.object({ dispatch: agentDispatchSchema, payload }))
        : jsonData(await fx.request(path, { ...saved.input, destination }, headers), receipt.extend({ payload }));
    };
    const expectedTuple = { bot: pd, chatId: 'pd-home' };
    const receipts = new DispatchReceipts(fx.stateDir);
    orca.state.pdReplaced = true;
    const replaced = await send();
    expect(replaced.payload).toBeUndefined();
    expect((await receipts.read())[replaced.dispatch.dispatchId]).toMatchObject({
      status: 'failed', started: false, orcaBotChat: expectedTuple,
    });
    Object.assign(orca.state, { pdReplaced: false, pdEditorMissing: true });
    const unbound = await send();
    expect(unbound.payload).toBeUndefined();
    expect((await receipts.read())[unbound.dispatch.dispatchId]).toMatchObject({
      status: 'failed', started: false, orcaBotChat: expectedTuple,
    });
    orca.state.pdEditorMissing = false;
    const matching = await send();
    expect(matching.payload).toBeUndefined();
    expect((await receipts.read())[matching.dispatch.dispatchId]).toMatchObject({
      started: true, status: 'delivered', orcaBotChat: expectedTuple, orcaWorktree: expect.stringMatching(/^worktree-[a-f0-9]{64}$/),
    });
    expect(orca.sent).toEqual([expect.arrayContaining(['--to', 'bot:' + pd, '--chat', 'pd-home'])]);
  } finally { await fx.close(); }
});

test.each(['V1 CLI', 'V2 CLI', 'V2 native'] as const)(
  '%s preserves delayed automatic intent after explicitly choosing a different Orca target', async mode => {
  const { fx, orca } = await setup();
  try {
    const first = await fx.targets(headers);
    const home = first.selectedTarget;
    if (!home) throw new Error('Missing automatic PD Home');
    const native = { providerId: 'host', instanceId: 'orca-host', targetRef: home.targetRef };
    const destination = mode === 'V2 native' ? native : home;
    const saved = await fx.comment('Keep the original automatic PD intent after switching to a Designer chat');
    const preferences = new AgentTargetPreferences(fx.stateDir);
    const session = createHash('sha256').update('local\0').update(fx.session).digest('hex');
    const select = async (key: typeof destination, expectedSelectionVersion: number) =>
      jsonData(await fx.request(fx.targetPath + '/select', { destination: key, expectedSelectionVersion }, headers), scopedAgentTargetsSchema);
    const pdChoice = await select(destination, first.selectionVersion);
    const designerReview = pdChoice.targets.find(target => target.targetRef === botSession('designer-review'));
    if (!designerReview) throw new Error('Missing Designer review chat');
    const designerKey = keyOfTarget(designerReview);
    await select(designerKey, pdChoice.selectionVersion);
    const state = await preferences.read(session, fx.workingCopyId);
    expect(state).toMatchObject({ selected: { key: designerKey }, previous: [expect.objectContaining({ key: destination })] });
    orca.state.projectAgent = true;
    const path = '/api/comments/' + saved.thread.id + '/dispatch-agent';
    const payload = z.unknown().optional();
    const result = mode === 'V1 CLI'
      ? await jsonData(await fx.request(path, { ...saved.input, ideId: 'orca', targetRef: home.targetRef }, headers, false),
          z.object({ dispatch: agentDispatchSchema, payload }))
      : await jsonData(await fx.request(path, { ...saved.input, destination }, headers), receipt.extend({ payload }));
    expect(result.payload).toBeUndefined();
    const receipts = new DispatchReceipts(fx.stateDir);
    await vi.waitFor(async () => expect((await receipts.read())[result.dispatch.dispatchId]).toMatchObject({
      status: 'failed', started: false, orcaAutomatic: true,
    }));
    expect(orca.sent).toEqual([]);

    const explicit = await fx.comment('Send to the explicitly chosen Designer despite competing terminals');
    const { dispatch } = await jsonData(await fx.request('/api/comments/' + explicit.thread.id + '/dispatch-agent',
      { ...explicit.input, destination: designerKey }, headers), receipt);
    await vi.waitFor(async () => expect((await receipts.read())[dispatch.dispatchId]).toMatchObject({ status: 'delivered' }));
    expect(orca.sent.map(args => args.slice(4, 8))).toEqual([['--to', 'bot:' + designer, '--chat', 'designer-review']]);
  } finally { await fx.close(); }
});

test('V2 journals the remembered worktree before a roster failure and refuses a moved exact Home', async () => {
  const { fx, orca } = await setup();
  try {
    const { selectedTarget: canonical, selectionVersion } = await fx.targets(headers);
    if (!canonical) throw new Error('Missing initial scoped Home');
    await jsonData(await fx.request(fx.targetPath + '/select', { destination: canonical, expectedSelectionVersion: selectionVersion }, headers),
      scopedAgentTargetsSchema);
    const destination = { ...canonical, instanceId: 'orca' };
    const saved = await fx.comment('Pin the saved Home scope even if the roster is unavailable');
    const send = async (retry = false) => (await jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent',
      { ...saved.input, destination, retry }, headers), receipt)).dispatch;
    orca.state.pdRosterFailed = true;
    const { dispatchId } = await send();
    const receipts = new DispatchReceipts(fx.stateDir);
    const pinned = { orcaWorktree: canonical.instanceId, orcaBotChat: { bot: pd, chatId: 'pd-home' } };
    await vi.waitFor(async () => expect((await receipts.read())[dispatchId]).toMatchObject({
      ...pinned, status: 'failed', attempt: 1, started: false,
    }));
    Object.assign(orca.state, { pdRelocated: true, pdRosterFailed: false });
    await send(true);
    await vi.waitFor(async () => expect((await receipts.read())[dispatchId]).toMatchObject({
      ...pinned, status: 'failed', attempt: 2, started: false,
    }));
    expect(orca.sent).toEqual([]);
  } finally { await fx.close(); }
});

test.each(['V1 explicit', 'V1 implicit', 'V2 explicit'] as const)(
  'native %s preserves a saved bot scope through a failed proof and relocation', async mode => {
  const { fx, orca } = await setup();
  try {
    const listed = await fx.targets(headers);
    if (!listed.selectedTarget) throw new Error('Missing scoped Home');
    const destination = { providerId: 'host', instanceId: 'orca-host', targetRef: listed.selectedTarget.targetRef } as const;
    await jsonData(await fx.request(fx.targetPath + '/select', { destination, expectedSelectionVersion: listed.selectionVersion }, headers),
      scopedAgentTargetsSchema);
    const saved = await fx.comment('Keep this native comment bound to its original Home');
    const path = '/api/comments/' + saved.thread.id + '/dispatch-agent';
    orca.state.pdRosterFailed = true;
    const legacy = mode === 'V1 explicit' ? { hostTarget: destination.targetRef, hostKind: 'orca' } : { ideId: 'orca' };
    const first = mode !== 'V2 explicit' ? (await jsonData(await fx.request(path,
      { ...saved.input, ...legacy }, headers, false), z.object({ dispatch: agentDispatchSchema }))).dispatch
      : (await jsonData(await fx.request(path, { ...saved.input, destination }, headers), receipt)).dispatch;
    const receipts = new DispatchReceipts(fx.stateDir);
    const pinned = { orcaWorktree: listed.selectedTarget.instanceId, orcaBotChat: { bot: pd, chatId: 'pd-home' } };
    expect((await receipts.read())[first.dispatchId]).toMatchObject({ ...pinned, status: 'failed', started: false });
    Object.assign(orca.state, { pdRosterFailed: false, pdRelocated: true });
    const retry = await jsonData(await fx.request(path, { ...saved.input, destination, retry: true }, headers), receipt);
    expect(retry.dispatch).toMatchObject({ destination, delivery: { status: 'failed' } });
    expect((await receipts.read())[first.dispatchId]).toMatchObject({ ...pinned, attempt: 2, status: 'failed', started: false });
    expect(orca.sent).toEqual([]);
  } finally { await fx.close(); }
});

test.each(['same migration', 'different destination'] as const)('a pending migration handles the concurrent %s', async mode => {
  const { fx, orca } = await setup();
  let release = () => {};
  const wait = new Promise<void>(resolve => { release = resolve; });
  try {
    const home = { providerId: 'orca' as const, instanceId: 'orca', targetRef: botSession('pd-home') };
    const preferences = new AgentTargetPreferences(fx.stateDir);
    const session = createHash('sha256').update('local\0').update(fx.session).digest('hex');
    await preferences.change(session, fx.workingCopyId, 0, current => ({ ...current, selected: { key: home, label: pd } }));
    let blocked = false;
    orca.hooks.beforePdRoster = async () => {
      if (blocked) return;
      blocked = true;
      await wait;
    };
    const saved = await fx.comment('Verify Home while another request updates the same preference');
    const { dispatch } = await jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent',
      { ...saved.input, destination: home }, headers), receipt);
    await vi.waitFor(() => expect(blocked).toBe(true));
    if (mode === 'same migration') expect(await fx.targets(headers)).toMatchObject({ selectionState: 'selected', selectionVersion: 2 });
    else {
      const another = { ...home, targetRef: botSession('designer-review') };
      await jsonData(await fx.request(fx.targetPath + '/select', { destination: another, expectedSelectionVersion: 1 }, headers),
        scopedAgentTargetsSchema);
    }
    release();
    const receipts = new DispatchReceipts(fx.stateDir);
    await vi.waitFor(async () => expect((await receipts.read())[dispatch.dispatchId]).toMatchObject({
      status: mode === 'same migration' ? 'delivered' : 'failed',
    }));
    expect(orca.sent.map(args => args.slice(4, 8))).toEqual(mode === 'same migration' ? [['--to', 'bot:' + pd, '--chat', 'pd-home']] : []);
  } finally { release(); await fx.close(); }
});

test('a V2 retry rejects another browser’s conflicting bot preference and keeps the V1 receipt pinned', async () => {
  const { fx, orca } = await setup();
  try {
    const { selectedTarget: destination } = await fx.targets(headers);
    if (!destination) throw new Error('Missing original scoped Home');
    const saved = await fx.comment('Retry only the original bot chat');
    const path = '/api/comments/' + saved.thread.id + '/dispatch-agent';
    orca.state.pdRosterFailed = true;
    const first = (await jsonData(await fx.request(path, { ...saved.input, ideId: 'orca' }, headers, false),
      z.object({ dispatch: agentDispatchSchema }))).dispatch;
    const receipts = new DispatchReceipts(fx.stateDir);
    const original = (await receipts.read())[first.dispatchId];
    const botChat = { bot: pd, chatId: 'pd-home' };
    expect(original).toMatchObject({ orcaBotChat: botChat, status: 'failed', orcaWorktree: destination.instanceId });

    Object.assign(orca.state, { pdRosterFailed: false, pdReplaced: true });
    const otherBrowser = { ...headers, [uiSessionHeader]: randomUUID() };
    const chooseOther = await jsonData(await fx.request(fx.targetPath + '/select', {
      destination, expectedSelectionVersion: 0,
    }, otherBrowser), scopedAgentTargetsSchema);
    expect(chooseOther).toMatchObject({ selectionState: 'selected', selectedTarget: destination, selectedLabel: replacementPd + ' · Home' });
    const conflict = await fx.request(path, { ...saved.input, destination, retry: true }, otherBrowser);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: { code: 'operation_conflict' } });
    expect((await receipts.read())[first.dispatchId]).toEqual(original);
    expect(orca.sent).toEqual([]);

    await jsonData(await fx.request(path, { ...saved.input, destination, retry: true }, headers), receipt);
    await vi.waitFor(async () => expect((await receipts.read())[first.dispatchId]).toMatchObject({
      attempt: 2, status: 'failed', started: false, orcaBotChat: botChat,
      connector: { key: destination, identity: { orcaBotChat: botChat } },
    }));
    expect(orca.sent).toEqual([]);

    orca.state.pdReplaced = false;
    await jsonData(await fx.request(path, { ...saved.input, destination, retry: true }, headers), receipt);
    await vi.waitFor(async () => expect((await receipts.read())[first.dispatchId]).toMatchObject({
      status: 'delivered', orcaBotChat: botChat, orcaWorktree: destination.instanceId,
      connector: { key: destination, identity: { orcaBotChat: botChat } },
    }));
    expect(orca.sent.map(args => args.slice(4, 8))).toEqual([['--to', 'bot:' + pd, '--chat', 'pd-home']]);
  } finally { await fx.close(); }
});

test('the same explicitly chosen bot releases a blocked automatic V1 receipt on V2 retry', async () => {
  const { fx, orca } = await setup();
  try {
    const { selectedTarget: destination, selectionVersion } = await fx.targets(headers);
    if (!destination) throw new Error('Missing original Home default');
    const saved = await fx.comment('Send after explicitly choosing the original Home');
    const path = '/api/comments/' + saved.thread.id + '/dispatch-agent';
    orca.state.projectAgent = true;
    const first = (await jsonData(await fx.request(path, { ...saved.input, ideId: 'orca' }, headers, false),
      z.object({ dispatch: agentDispatchSchema }))).dispatch;
    const receipts = new DispatchReceipts(fx.stateDir);
    const botChat = { bot: pd, chatId: 'pd-home' };
    expect((await receipts.read())[first.dispatchId]).toMatchObject({
      status: 'failed', started: false, orcaAutomatic: true, orcaWorktree: destination.instanceId, orcaBotChat: botChat,
    });

    const retry = async () => jsonData(await fx.request(path, { ...saved.input, destination, retry: true }, headers), receipt);
    await retry();
    await vi.waitFor(async () => expect((await receipts.read())[first.dispatchId]).toMatchObject({ attempt: 2, status: 'failed', started: false }));
    expect(orca.sent).toEqual([]);
    await jsonData(await fx.request(fx.targetPath + '/select', { destination, expectedSelectionVersion: selectionVersion }, headers),
      scopedAgentTargetsSchema);
    expect(orca.state.projectAgent).toBe(true);
    await retry();
    await vi.waitFor(async () => expect((await receipts.read())[first.dispatchId]).toMatchObject({
      attempt: 3, status: 'delivered', orcaWorktree: destination.instanceId, orcaBotChat: botChat,
      connector: { key: destination, identity: { orcaBotChat: botChat } },
    }));
    expect(orca.sent.map(args => args.slice(4, 8))).toEqual([['--to', 'bot:' + pd, '--chat', 'pd-home']]);
  } finally { await fx.close(); }
});

test('a positively verified V1 standalone session may retry through the same session', async () => {
  const { fx, orca } = await setup();
  try {
    Object.assign(orca.state, { designerScoped: true, designerLinked: true, linkedStandalone: true, sendRejected: true });
    const saved = await fx.comment('Retry a verified standalone session after a rejected send');
    const ref = botSession('standalone');
    const path = '/api/comments/' + saved.thread.id + '/dispatch-agent';
    const request = { ...saved.input, ideId: 'orca', targetRef: ref };
    const first = (await jsonData(await fx.request(path, request, headers, false), z.object({ dispatch: agentDispatchSchema }))).dispatch;
    const receipts = new DispatchReceipts(fx.stateDir);
    await vi.waitFor(async () => expect((await receipts.read())[first.dispatchId]).toMatchObject({
      attempt: 1, started: true, status: 'failed', orcaRecipientProof: 'standalone',
    }));
    orca.state.sendRejected = false;
    await jsonData(await fx.request(path, { ...request, retry: true }, headers, false), z.object({ dispatch: agentDispatchSchema }));
    await vi.waitFor(async () => expect((await receipts.read())[first.dispatchId]).toMatchObject({
      attempt: 2, status: 'delivered', orcaRecipientProof: 'standalone',
    }));
    expect(orca.sent.map(args => args.slice(4, 7))).toEqual([['--to', ref, '--type'], ['--to', ref, '--type']]);
  } finally { await fx.close(); }
});

test.each([1, 2] as const)('V%s preserves saved standalone proof when the first lookup fails before claim', async version => {
  const { fx, orca } = await setup();
  try {
    Object.assign(orca.state, { designerScoped: true, designerLinked: true, linkedStandalone: true });
    const listed = await fx.targets(headers);
    const standalone = listed.targets.find(target => target.targetRef === botSession('standalone'));
    if (!standalone) throw new Error('Missing standalone chat');
    const destination = keyOfTarget(standalone);
    await jsonData(await fx.request(fx.targetPath + '/select', { destination, expectedSelectionVersion: listed.selectionVersion }, headers),
      scopedAgentTargetsSchema);
    const saved = await fx.comment('Preserve the saved standalone recipient until its editor returns');
    const path = '/api/comments/' + saved.thread.id + '/dispatch-agent';
    const send = async (retry = false) => version === 1
      ? jsonData(await fx.request(path, { ...saved.input, ideId: 'orca', retry }, headers, false), z.object({ dispatch: agentDispatchSchema }))
      : jsonData(await fx.request(path, { ...saved.input, destination, retry }, headers), receipt);
    const receipts = new DispatchReceipts(fx.stateDir);
    orca.state.designerScoped = false;
    const { dispatch } = await send();
    await vi.waitFor(async () => expect((await receipts.read())[dispatch.dispatchId]).toMatchObject({
      started: false, status: 'failed', orcaRecipientProof: 'standalone', orcaWorktree: destination.instanceId,
    }));
    expect(orca.sent).toEqual([]);
    orca.state.designerScoped = true;
    await send(true);
    await vi.waitFor(async () => expect((await receipts.read())[dispatch.dispatchId]).toMatchObject({
      attempt: 2, status: 'delivered', orcaRecipientProof: 'standalone', orcaWorktree: destination.instanceId,
    }));
    expect(orca.sent.map(args => args.slice(4, 7))).toEqual([['--to', destination.targetRef, '--type']]);
  } finally { await fx.close(); }
});
test.each(['legacy alias', 'implicit'] as const)('observed Home survives a first failed %s V1 proof and metadata loss', async mode => {
  const { fx, orca } = await setup();
  try {
    const { selectedTarget: home, selectionState } = await fx.targets(headers);
    expect(selectionState).toBe('default');
    if (!home) throw new Error('Missing scoped Home chat');
    const saved = await fx.comment('Preserve the previously observed Home route');
    const dispatch = async (retry = false) => jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent',
      { ...saved.input, ideId: 'orca', ...(mode === 'legacy alias' ? { targetRef: home.targetRef } : {}), retry }, headers, false),
    z.object({ dispatch: agentDispatchSchema }));
    const receipts = new DispatchReceipts(fx.stateDir);
    orca.state.pdRosterFailed = true;
    expect(await fx.targets(headers)).toMatchObject({ selectionState: 'none' });
    const first = (await dispatch()).dispatch;
    const route = { orcaWorktree: home.instanceId, orcaBotChat: { bot: pd, chatId: 'pd-home' } };
    expect((await receipts.read())[first.dispatchId]).toMatchObject({
      ...route, attempt: 1, started: false, status: 'failed',
    });

    orca.state.pdDisowned = true;
    await dispatch(true);
    await vi.waitFor(async () => expect((await receipts.read())[first.dispatchId]).toMatchObject({ ...route, attempt: 2, status: 'failed' }));
    expect(orca.sent).toEqual([]);
    expect(orca.shown).not.toContain(home.targetRef);

    Object.assign(orca.state, { pdDisowned: false, pdRosterFailed: false });
    await dispatch(true);
    await vi.waitFor(async () => expect((await receipts.read())[first.dispatchId]).toMatchObject({ ...route, attempt: 3, status: 'delivered' }));
    expect(orca.sent.map(args => args.slice(4, 8))).toEqual([['--to', 'bot:' + pd, '--chat', 'pd-home']]);
  } finally { await fx.close(); }
});

test('an implicit V1 receipt pins the fresh worktree scope before sending and fences a relocated Home', async () => {
  const { fx, orca } = await setup();
  try {
    const desktop = await readOrcaDesktop(orca.run);
    const worktree = desktop?.worktrees.find(item => item.bot === pd);
    if (!worktree) throw new Error('Missing Home worktree');
    const saved = await fx.comment('Keep the original implicit recipient across retries');
    const dispatch = async (retry = false) => jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent',
      { ...saved.input, ideId: 'orca', retry }, headers, false), z.object({ dispatch: agentDispatchSchema }));
    const receipts = new DispatchReceipts(fx.stateDir);
    orca.state.sendRejected = true;
    const first = (await dispatch()).dispatch;
    const route = { orcaWorktree: orcaWorktreeInstance(worktree.worktreeId, fx.workingCopyId), orcaBotChat: { bot: pd, chatId: 'pd-home' } };
    await vi.waitFor(async () => expect((await receipts.read())[first.dispatchId]).toMatchObject({
      ...route, attempt: 1, started: true, status: 'failed',
    }));
    Object.assign(orca.state, { pdRelocated: true, sendRejected: false });
    await dispatch(true);
    await vi.waitFor(async () => expect((await receipts.read())[first.dispatchId]).toMatchObject({ ...route, attempt: 2, status: 'failed', started: false }));
    expect(orca.sent.map(args => args.slice(4, 8))).toEqual([['--to', 'bot:' + pd, '--chat', 'pd-home']]);
  } finally { await fx.close(); }
});

test.each(['canonical', 'legacy'] as const)('a first failed V1 proof pins the %s preference scope and bot tuple for retry', async savedKey => {
  const { fx, orca } = await setup();
  try {
    orca.state.designerScoped = true;
    const initial = await fx.targets(headers);
    const target = initial.targets.find(item => item.targetRef === botSession('designer-review'));
    if (!target) throw new Error('Missing scoped Designer chat');
    const canonical = keyOfTarget(target);
    if (savedKey === 'canonical') {
      await jsonData(await fx.request(fx.targetPath + '/select',
        { destination: canonical, expectedSelectionVersion: initial.selectionVersion }, headers), scopedAgentTargetsSchema);
    } else {
      const preferences = new AgentTargetPreferences(fx.stateDir);
      const selected = { key: { ...canonical, instanceId: 'orca' }, label: target.label,
        identity: { orcaBotChat: { bot: designer, chatId: 'designer-review' } } };
      const session = createHash('sha256').update('local\0').update(fx.session).digest('hex');
      await preferences.change(session, fx.workingCopyId, initial.selectionVersion, current => ({ ...current, selected }));
      expect(await fx.targets(headers)).toMatchObject({ selectedTarget: canonical, selectionState: 'selected' });
    }
    const saved = await fx.comment('Retry only the original scoped bot chat');
    const dispatch = async (retry = false) => jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent',
      { ...saved.input, ideId: 'orca', targetRef: canonical.targetRef, retry }, headers, false), z.object({ dispatch: agentDispatchSchema }));
    const receipts = new DispatchReceipts(fx.stateDir);
    orca.state.designerClosed = true;
    const first = (await dispatch()).dispatch;
    expect(first).toMatchObject({ status: 'failed', errorCode: 'agent_unavailable' });
    const route = { orcaWorktree: canonical.instanceId, orcaBotChat: { bot: designer, chatId: 'designer-review' } };
    expect((await receipts.read())[first.dispatchId]).toMatchObject({ ...route, started: false, attempt: 1 });

    orca.state.designerDisowned = true;
    await dispatch(true);
    await vi.waitFor(async () => expect((await receipts.read())[first.dispatchId]).toMatchObject({ ...route, status: 'failed', attempt: 2 }));
    Object.assign(orca.state, { designerDisowned: false, designerClosed: false, designerRelocated: true });
    await dispatch(true);
    await vi.waitFor(async () => expect((await receipts.read())[first.dispatchId]).toMatchObject({ ...route, status: 'failed', attempt: 3 }));
    expect(orca.shown).toEqual([]);
    expect(orca.sent).toEqual([]);

    orca.state.designerRelocated = false;
    orca.reads.length = 0;
    await dispatch(true);
    await vi.waitFor(async () => expect((await receipts.read())[first.dispatchId]).toMatchObject({ ...route, status: 'delivered', attempt: 4 }));
    expect(orca.reads).toEqual([['bot', 'chats', '--bot', designer, '--json']]);
    expect(orca.sent.map(args => args.slice(4, 8))).toEqual([['--to', 'bot:' + designer, '--chat', 'designer-review']]);
  } finally { await fx.close(); }
});

test('a bot-linked workspace offers only its proven standalone pane and exact active bot chats', async () => {
  const { fx, orca } = await setup();
  try {
    Object.assign(orca.state, { designerScoped: true, designerLinked: true, designerClosed: true, linkedStandalone: true });
    const first = await fx.targets(headers);
    const standalone = first.targets.find(item => item.targetRef === botSession('standalone'));
    expect(standalone).toMatchObject({ selectable: true, project: { match: 'exact' } });
    if (!standalone) throw new Error('Missing verified linked standalone session');
    expect(first.targets.some(item => [botSession('designer-review'), botSession('unknown')].includes(item.targetRef))).toBe(false);
    expect(orca.reads.filter(args => args[3] === designer)).toEqual([
      ['bot', 'chats', '--bot', designer, '--json'], ['bot', 'chats', '--bot', designer, '--all', '--json'],
    ]);
    const destination = keyOfTarget(standalone);
    await jsonData(await fx.request(fx.targetPath + '/select',
      { destination, expectedSelectionVersion: first.selectionVersion }, headers), scopedAgentTargetsSchema);
    const saved = await fx.comment('Send to the standalone chat within the linked project');
    await jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent', { ...saved.input, destination }, headers), receipt);
    await vi.waitFor(() => expect(orca.sent).toHaveLength(1));
    expect(orca.sent[0]?.slice(4, 7)).toEqual(['--to', botSession('standalone'), '--type']);
  } finally { await fx.close(); }
});

test('fences a suspended foreign editor and keeps unrelated panes when project ownership is ambiguous', async () => {
  const { fx, orca } = await setup();
  try {
    orca.state.designerSuspendedForeign = true;
    const foreign = await fx.targets(headers);
    expect(foreign.targets.every(target => !target.label.startsWith(designer))).toBe(true);
    expect(orca.reads.every(args => args[3] !== designer)).toBe(true);
    Object.assign(orca.state, { designerSuspendedForeign: false, projectAgent: true, ambiguous: true });
    const ambiguous = await fx.targets(headers);
    expect(ambiguous).toMatchObject({ selectedTarget: null, selectionState: 'none' });
    expect(ambiguous.targets).toContainEqual(expect.objectContaining({ label: designer + ' · Design review', selectable: true }));
    expect(ambiguous.targets.every(target => target.project.match === 'unknown' && target.targetRef !== 'term_review')).toBe(true);
  } finally { await fx.close(); }
});

test.each([false, true])('an exact-to-unbound transition preserves the selected bot route (desktop lost bot metadata: %s)', async disowned => {
  const { fx, orca } = await setup();
  try {
    orca.state.designerScoped = true;
    const first = await fx.targets(headers);
    const exact = first.targets.find(target => target.targetRef === botSession('designer-review'));
    expect(exact?.project.match).toBe('exact');
    if (!exact) throw new Error('Missing exact Designer chat');
    const destination = { ...keyOfTarget(exact), instanceId: 'orca' };
    await jsonData(await fx.request(fx.targetPath + '/select', { destination, expectedSelectionVersion: first.selectionVersion }, headers),
      scopedAgentTargetsSchema);
    Object.assign(orca.state, { designerScoped: false, designerUnbound: true, designerRemoved: true, designerDisowned: disowned });
    const saved = await fx.comment('Do not fall back to generic session mail');
    await jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent', { ...saved.input, destination }, headers), receipt);
    await vi.waitFor(async () => expect((await fx.statuses(saved.thread.id))[0]?.dispatch.delivery)
      .toMatchObject({ phase: 'settled', status: 'failed', code: 'target_unavailable' }));
    expect(orca.sent).toEqual([]);
    expect(orca.shown).toEqual([]);
  } finally { await fx.close(); }
});
