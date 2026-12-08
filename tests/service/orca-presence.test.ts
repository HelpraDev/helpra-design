import path from 'node:path';
import { createDemoProject } from '../../src/project/index.js';
import { expect, test, vi } from 'vitest';
import { z } from 'zod';
import { agentRuntimeStatusHeader, scopedAgentTargetsSchema } from '../../src/contracts/agent-delivery.js';
import { ideStatusPath, sessionIdeHeader, type AgentTargetKey } from '../../src/contracts/agent-providers.js';
import { agentTargetsSchema } from '../../src/contracts/agent-targets.js';
import { keyOfTarget } from '../../src/shared/agent-dispatch.js';
import { discoverOrca, readOrcaDesktop, readOrcaTargets } from '../../src/service/agent/orca.js';
import { legacyScopedAgentTargetsSchema } from '../fixtures/legacy-agent-targets.js';
import { agentFixture, electron, jsonData } from './agent-harness.js';

const workspace = 'fixture-worktree';
const chat = (name: string, parentPaneKey?: string) => ({
  displayName: name, address: 'orca_session_id:' + name, paneKey: name + ':leaf', parentPaneKey,
});
const group = (tabId: string) => ({ type: 'group', activeTabId: tabId, tabs: [{ tabId, activeLeafId: 'leaf' }] });
const headers = { 'User-Agent': electron, [sessionIdeHeader]: 'orca' };
const runtimeHeaders = { ...headers, [agentRuntimeStatusHeader]: '1' };

async function desktop(mode: 'split' | 'worker' | 'browser' | 'empty' | 'offline', readAgent?: (target: string | undefined) => Promise<unknown>) {
  const agents = [chat('Designer'), chat('Reviewer'), chat('Worker', 'Designer:leaf')];
  const editor = () => ({ worktreeId: workspace, url: origin, active: mode === 'split', loaded: true });
  const browser = { worktreeId: workspace, url: 'https://other.example', active: true, loaded: true };
  let origin = '';
  const run = vi.fn(async ([resource, action, target]: string[]) => {
    if (resource === 'worktree') {
      if (mode === 'offline') throw new Error('worktree ps timed out');
      return { worktrees: [{ worktreeId: workspace, isActive: true, agents: mode === 'empty' ? [] : agents }] };
    }
    if (resource === 'tab' && action === 'current') {
      if (mode === 'worker' || mode === 'empty') throw new Error('browser_no_tab');
      return { tab: mode === 'browser' ? browser : editor() };
    }
    if (resource === 'tab') return { tabs: mode === 'browser' ? [browser, editor()] : [editor()] };
    if (resource === 'terminal') return { terminals: [], visualLayouts: [{ worktreeId: workspace, root: {
      type: 'split', first: group(mode === 'split' ? 'Designer' : 'Home'), second: group(mode === 'split' ? 'Reviewer' : 'Worker'),
    } }] };
    if (resource === 'agent' && readAgent) return readAgent(target);
    if (resource === 'agent') return { places: agents.filter(agent => agent.address === target).map(agent => ({
      worktreeId: workspace, paneKey: agent.paneKey, kind: 'chat', state: agent.displayName === 'Reviewer' && mode !== 'split' ? 'sleeping' : 'idle',
    })) };
    throw new Error('Unexpected CLI command');
  });
  const fx = await agentFixture({ orcaCommand: run }, { DESIGN_T3_ENABLED: '0' });
  origin = fx.control() + '/?' + new URLSearchParams({ workingCopyId: fx.workingCopyId });
  return { ...fx, run };
}

test('split panes list both verified chats without choosing an Orca recipient by default', async () => {
  const fx = await desktop('split');
  try {
    const legacy = await jsonData(await fx.request('/api/agent-targets', undefined, headers, false), agentTargetsSchema);
    expect(legacy).toMatchObject({ status: 'detected', selectedIdeId: null });
    expect(legacy.activeIdeTargets.map(item => [item.currentAgent.agentName, item.isSelectedForSession])).toEqual([
      ['Designer', false], ['Reviewer', false],
    ]);
    for (const preference of ['auto', 'orca']) {
      const scoped = await fx.targets({ ...headers, [sessionIdeHeader]: preference });
      expect(scoped.targets.map(item => item.label)).toEqual(['Designer', 'Reviewer']);
      expect(scoped).toMatchObject({ selectedTarget: null, selectionState: 'none' });
    }
    const scoped = await fx.targets(headers);
    const reviewer = scoped.targets.find(item => item.label === 'Reviewer');
    if (!reviewer) throw new Error('The second split chat is missing');
    const destination = keyOfTarget(reviewer);
    const rejected = await fx.request('/api/agent-targets/select', { ideId: 'orca' }, headers, false);
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: { code: 'invalid_input', message: expect.stringContaining('Select a thread in the working copy') } });
    const selected = await fx.request(fx.targetPath + '/select', { destination, expectedSelectionVersion: scoped.selectionVersion }, headers);
    expect(await jsonData(selected, scopedAgentTargetsSchema)).toMatchObject({ selectedTarget: destination, selectionState: 'selected' });
    expect(fx.run.mock.calls.map(([args]) => args)).not.toContainEqual(['agent', 'show', 'orca_session_id:Worker', '--json']);
  } finally { await fx.close(); }
});

test('keeps a disconnected explicit chat stale when a different Orca chat remains', async () => {
  let reviewerOpen = true;
  const fx = await desktop('split', async ref => {
    const name = ref === 'orca_session_id:Reviewer' ? 'Reviewer' : 'Designer';
    return { places: reviewerOpen || name !== 'Reviewer' ? [{ worktreeId: workspace, paneKey: name + ':leaf',
      kind: 'chat', state: name === 'Designer' ? 'working' : 'idle' }] : [] };
  });
  try {
    const scoped = await fx.targets(runtimeHeaders);
    const reviewer = scoped.targets.find(item => item.label === 'Reviewer');
    if (!reviewer) throw new Error('Missing reviewer');
    const destination = keyOfTarget(reviewer);
    const response = await fx.request(fx.targetPath + '/select', { destination, expectedSelectionVersion: scoped.selectionVersion }, runtimeHeaders);
    expect(await jsonData(response, scopedAgentTargetsSchema)).toMatchObject({ selectedTarget: destination, selectionState: 'selected' });
    reviewerOpen = false;
    const refreshed = await fx.targets({ ...runtimeHeaders, 'Cache-Control': 'no-cache' });
    expect(refreshed).toMatchObject({ selectedTarget: destination, selectionState: 'stale',
      targets: [{ label: 'Designer', state: 'busy' }] });
  } finally { await fx.close(); }
});

test('IDE status returns from the shared desktop probe while target checks are held', async () => {
  let finish!: (value: unknown) => void;
  const held = new Promise(resolve => { finish = resolve; });
  const readAgent = vi.fn(() => held);
  const fx = await desktop('split', readAgent);
  const targets = fx.targets(headers);
  try {
    await vi.waitFor(() => expect(readAgent).toHaveBeenCalled());
    const status = fx.request(ideStatusPath, undefined, headers).then(response => jsonData(response, z.array(z.string())));
    await expect(Promise.race([status, new Promise(resolve => setTimeout(resolve, 500, 'still waiting'))])).resolves.toEqual(['orca']);
    expect(fx.run.mock.calls.filter(([args]) => args[0] === 'worktree')).toHaveLength(1);
  } finally {
    finish({ places: [] });
    await targets;
    await fx.close();
  }
});

test('an incomplete Orca scan offers the verified chat but requires an explicit target', async () => {
  const fx = await desktop('split', async target => {
    if (target === 'orca_session_id:Reviewer') throw new Error('agent show failed');
    return { places: [{ worktreeId: workspace, paneKey: 'Designer:leaf', kind: 'chat', state: 'idle' }] };
  });
  try {
    for (const preference of ['auto', 'orca']) {
      const scoped = await fx.targets({ ...runtimeHeaders, [sessionIdeHeader]: preference });
      expect(scoped.providers).toContainEqual({ providerId: 'orca', state: 'discovery_failed', runtimeDetected: true });
      expect(scoped.targets.map(item => item.label)).toEqual(['Designer']);
      expect(scoped).toMatchObject({ selectedTarget: null, selectionState: 'none' });
    }
    const legacy = await jsonData(await fx.request('/api/agent-targets', undefined, headers, false), agentTargetsSchema);
    expect(legacy).toMatchObject({ status: 'detected', selectedIdeId: null, discoveryIncomplete: true,
      activeIdeTargets: [expect.objectContaining({ isSelectedForSession: false })] });
    expect(await discoverOrca(fx.run, fx.control(), electron)).toEqual([]);
    expect((await fx.request('/api/agent-targets/select', { ideId: 'orca' }, headers, false)).ok).toBe(false);
    const scoped = await fx.targets(headers);
    const target = scoped.targets[0];
    if (!target) throw new Error('Missing verified Orca recipient');
    const destination = keyOfTarget(target);
    const selected = await fx.request(fx.targetPath + '/select', { destination, expectedSelectionVersion: scoped.selectionVersion }, headers);
    expect(await jsonData(selected, scopedAgentTargetsSchema)).toMatchObject({ selectedTarget: destination, selectionState: 'selected' });
  } finally { await fx.close(); }
});

test('withholds automatic selection when a competing mailbox has two live placements', async () => {
  const fx = await desktop('split', async target => ({
    places: target === 'orca_session_id:Designer' ? [
      { worktreeId: workspace, paneKey: 'Designer:leaf', kind: 'chat', state: 'idle' },
      { worktreeId: 'second-worktree', paneKey: 'DesignerCopy:leaf', kind: 'chat', state: 'idle' },
    ] : [{ worktreeId: workspace, paneKey: 'Reviewer:leaf', kind: 'chat', state: 'idle' }],
  }));
  try {
    const scoped = await fx.targets(headers);
    expect(scoped.targets.map(target => target.targetRef)).toEqual(['orca_session_id:Reviewer']);
    expect(scoped.selectedTarget).toBeNull();
    expect(scoped.providers).toContainEqual({ providerId: 'orca', state: 'discovery_failed' });
  } finally { await fx.close(); }
});

test('scoped v2 requests retain the legacy strict shape unless runtime status is requested', async () => {
  const fx = await desktop('offline');
  try {
    const extended = await fx.targets(runtimeHeaders);
    expect(extended.providers).toContainEqual({ providerId: 'orca', state: 'discovery_failed', runtimeDetected: false });
    const legacy = await jsonData(await fx.request(fx.targetPath, undefined, headers), legacyScopedAgentTargetsSchema);
    expect(legacy.providers).toContainEqual({ providerId: 'orca', state: 'discovery_failed' });
    expect(legacy).toMatchObject({ targets: [], selectedTarget: null, selectionState: 'none' });
    const changed = await fx.request(fx.targetPath + '/select', { requested: false, expectedSelectionVersion: legacy.selectionVersion }, headers);
    const legacyChange = await jsonData(changed, legacyScopedAgentTargetsSchema);
    expect(legacyChange).toMatchObject({ requested: false, selectedTarget: null });
    const extendedChange = await fx.request(fx.targetPath + '/select', {
      requested: true, expectedSelectionVersion: legacyChange.selectionVersion,
    }, runtimeHeaders);
    expect((await jsonData(extendedChange, scopedAgentTargetsSchema)).providers).toEqual(extended.providers);
  } finally { await fx.close(); }
});

test('target discovery keeps completed results when its shared deadline aborts the remaining checks', async () => {
  vi.useFakeTimers();
  const signals: AbortSignal[] = [];
  const origin = 'http://localhost:4200';
  const run = vi.fn(async ([resource, , target]: string[], signal?: AbortSignal) => {
    if (resource === 'worktree') return { worktrees: [{ worktreeId: workspace, isActive: true,
      agents: Array.from({ length: 12 }, (_, index) => chat('chat-' + index)),
    }] };
    if (resource === 'tab') return { worktreeId: workspace, url: origin, active: true };
    if (resource === 'terminal') return { terminals: [] };
    if (resource === 'agent' && target === 'orca_session_id:chat-0') return {
      places: [{ worktreeId: workspace, paneKey: 'chat-0:leaf', kind: 'chat', state: 'idle' }],
    };
    if (signal) signals.push(signal);
    return new Promise(() => {});
  });
  try {
    const desktop = await readOrcaDesktop(run);
    if (!desktop) throw new Error('Missing Orca desktop');
    const result = readOrcaTargets(run, origin, desktop);
    const outcome = Promise.race([result, new Promise(resolve => setTimeout(resolve, 4100, 'still waiting'))]);
    await vi.advanceTimersByTimeAsync(4100);
    await expect(outcome).resolves.toEqual({ targets: [expect.objectContaining({
      currentAgent: expect.objectContaining({ targetRef: 'orca_session_id:chat-0' }),
    })], complete: false });
    expect(signals).toHaveLength(3);
    expect(signals.every(signal => signal.aborted)).toBe(true);
  } finally { vi.useRealTimers(); }
});

test.each(['worker', 'browser'] as const)('discovers the verified parent when focus is on a %s', async mode => {
  const fx = await desktop(mode);
  try {
    const scoped = await fx.targets(headers);
    expect(scoped.targets.map(item => item.targetRef)).toEqual(['orca_session_id:Designer']);
    expect(scoped.selectedTarget?.targetRef).toBe('orca_session_id:Designer');
    expect(fx.run).toHaveBeenCalledWith(['tab', 'list', '--worktree', 'all', '--json'], expect.any(AbortSignal), 'discovery');
  } finally { await fx.close(); }
});

test('retries retain the original folder recipient after its editor switches working copies', async () => {
  const folders = ['folder:works', 'folder:designer'];
  const original = chat('Works');
  const designer = chat('Designer');
  const agents = [original, designer];
  const sent: string[] = [];
  let otherCopy = '';
  let focused = 0;
  let origin = '';
  const run = vi.fn(async (args: string[]) => {
    const [resource, action, target, selector] = args;
    if (resource === 'worktree') return { worktrees: folders.map((worktreeId, index) => ({
      worktreeId, isActive: index === focused, agents: [{ ...agents[index], agentType: 'antigravity', structuredHostOwned: true }],
    })) };
    if (resource === 'tab' && action === 'current') {
      expect(selector).toBe(folders[focused]);
      throw new Error('browser_no_tab');
    }
    if (resource === 'tab') return { tabs: folders.map((worktreeId, index) => ({ worktreeId, url: index === focused ? origin : otherCopy, active: false, loaded: true })) };
    if (resource === 'terminal') return { terminals: [], visualLayouts: [] };
    if (resource === 'agent') return { places: agents.flatMap((agent, index) => agent.address === target
      ? [{ worktreeId: folders[index], paneKey: agent.paneKey, kind: 'chat', state: 'working' }] : []) };
    if (resource === 'orchestration' && action === 'send') {
      sent.push(args[args.indexOf('--to') + 1] ?? '');
      return { messageId: 'fixture-home-mail' };
    }
    throw new Error('Unexpected CLI command');
  });
  const fx = await agentFixture({ orcaCommand: run }, { DESIGN_T3_ENABLED: '0' });
  origin = fx.control() + '/?' + new URLSearchParams({ workingCopyId: fx.workingCopyId });
  otherCopy = fx.control() + '/?workingCopyId=other-copy';
  async function dispatch(saved: Awaited<ReturnType<typeof fx.comment>>, destination?: AgentTargetKey, retry?: boolean) {
    const response = await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent', { ...saved.input, destination, retry }, headers);
    expect(response.status).toBe(200);
  }
  try {
    const former = (await fx.targets(headers)).selectedTarget;
    expect(former?.targetRef).toBe(original.address);
    if (!former) throw new Error('Missing original Home chat');
    const oldComment = await fx.comment('Comment prepared for the previous folder');
    focused = 1;
    expect(await jsonData(await fx.request(ideStatusPath, undefined, headers), z.array(z.string()))).toEqual(['orca']);
    const active = (await fx.targets({ ...headers, 'Cache-Control': 'no-cache' })).selectedTarget;
    expect(active?.targetRef).toBe(designer.address);
    if (!active) throw new Error('Missing active Designer Home chat');

    await dispatch(oldComment, former);
    const failed = { destination: former, delivery: { phase: 'settled', status: 'failed', code: 'target_unavailable' } };
    await vi.waitFor(async () => expect((await fx.statuses(oldComment.thread.id))[0]?.dispatch).toMatchObject({ ...failed, attempt: 1 }));
    await dispatch(oldComment, undefined, true);
    await vi.waitFor(async () => expect((await fx.statuses(oldComment.thread.id))[0]?.dispatch).toMatchObject({ ...failed, attempt: 2 }));
    expect(sent).toEqual([]);

    const freshComment = await fx.comment('Comment for the current Designer Home chat');
    await dispatch(freshComment, active);
    await vi.waitFor(async () => expect((await fx.statuses(freshComment.thread.id))[0]?.dispatch).toMatchObject({
      destination: active, delivery: { phase: 'settled', status: 'accepted', externalMessageId: 'fixture-home-mail' },
    }), { timeout: 5000 });
    expect(sent).toEqual([designer.address]);
  } finally { await fx.close(); }
});

test.each(['empty', 'offline'] as const)('API distinguishes an %s Orca desktop', async mode => {
  const fx = await desktop(mode);
  const connected = mode === 'empty';
  try {
    expect(await jsonData(await fx.request(ideStatusPath, undefined, headers), z.array(z.string()))).toEqual(connected ? ['orca'] : []);
    expect(await jsonData(await fx.request('/api/agent-targets', undefined, headers, false), agentTargetsSchema))
      .toEqual({ status: connected ? 'detected' : 'none', selectedIdeId: null, activeIdeTargets: [],
        ...(!connected ? { discoveryIncomplete: true } : {}) });
    const scoped = await fx.targets(runtimeHeaders);
    expect(scoped.providers).toContainEqual({
      providerId: 'orca', state: connected ? 'no_threads' : 'discovery_failed', runtimeDetected: connected,
    });
    expect(scoped).toMatchObject({ selectedTarget: null, selectionState: 'none' });
    expect(scoped.targets).toEqual([]);
  } finally { await fx.close(); }
});

test('focus revalidation bypasses a stale Orca discovery shared by scoped reads', async () => {
  const fx = await desktop('split');
  try {
    fx.run.mockResolvedValueOnce({ worktrees: [] });
    expect((await fx.targets(headers)).targets).toEqual([]);
    expect((await fx.targets(headers)).targets).toEqual([]);
    const next = await fx.targets({ ...headers, 'Cache-Control': 'no-cache' });
    expect(next.targets.map(item => item.label)).toEqual(['Designer', 'Reviewer']);
  } finally { await fx.close(); }
});

test('isolates cached chat rosters across copies and preserves selected chats from background worktrees', async () => {
  const home = chat('Home');
  const background = chat('Background');
  const other = chat('Other');
  const sent: string[] = [];
  let active = 'home';
  let backgroundActive = false;
  let origin = '';
  const copies = new Map<string, string>();
  const worktrees = new Map([['home', home], ['background', background], ['other', other]]);
  const run = async ([resource, action, id, ...rest]: string[]) => {
    if (resource === 'worktree') return { worktrees: [...worktrees].map(([worktreeId, agent]) =>
      ({ worktreeId, isActive: worktreeId === active || backgroundActive && worktreeId === 'background', agents: [agent] })) };
    if (resource === 'tab' && action === 'list') return { tabs: [...copies].map(([worktreeId, copy]) =>
      ({ worktreeId, url: origin + '/?workingCopyId=' + copy, loaded: true, active: worktreeId === active })) };
    if (resource === 'terminal') return { terminals: [] };
    if (resource === 'agent') return { places: [...worktrees].flatMap(([worktreeId, agent]) => agent.address === id
      ? [{ worktreeId, paneKey: agent.paneKey, kind: 'chat', state: 'idle' }] : []) };
    if (resource === 'orchestration' && action === 'send') {
      sent.push(rest[rest.indexOf('--to') + 1] ?? '');
      return { messageId: 'fixture' };
    }
    throw new Error('Unexpected CLI command');
  };
  const fx = await agentFixture({ orcaCommand: run }, { DESIGN_T3_ENABLED: '0' });
  try {
    const otherRoot = path.join(fx.stateDir, 'other-copy');
    await createDemoProject(otherRoot);
    const second = await fx.execute('design_open_project', { rootPath: otherRoot });
    origin = fx.control();
    copies.set('home', fx.workingCopyId).set('background', fx.workingCopyId).set('other', second.workingCopyId);
    const otherPath = '/api/working-copies/' + second.workingCopyId + '/agent-targets';
    const refreshing = { ...headers, 'Cache-Control': 'no-cache' };
    async function listOther(init = headers) {
      return jsonData(await fx.request(otherPath, undefined, init), scopedAgentTargetsSchema);
    }
    for (const focus of ['home', 'other']) {
      active = focus;
      // The browser revalidates discovery after a focus change.
      const requestHeaders = focus === 'home' ? headers : refreshing;
      const [first, second] = await Promise.all([fx.targets(requestHeaders), listOther(requestHeaders)]);
      expect(first.targets.map(target => target.targetRef)).toEqual([home.address, background.address]);
      if (focus === 'home') {
        expect(first).toMatchObject({ selectedTarget: { targetRef: home.address }, selectionState: 'default' });
      } else {
        expect(first).toMatchObject({ selectedTarget: null, selectionState: 'none' });
      }
      expect(second.targets.map(target => target.targetRef)).toEqual([other.address]);
      expect(second.selectedTarget?.targetRef).toBe(other.address);
    }
    active = 'home';
    backgroundActive = true;
    const choices = await fx.targets(refreshing);
    expect(choices.targets.map(row => row.targetRef)).toEqual([home.address, background.address]);
    expect(choices.selectedTarget?.targetRef).toBe(home.address);
    const target = choices.targets.find(row => row.targetRef === background.address);
    const foreign = (await listOther()).selectedTarget;
    if (!target || !foreign) throw new Error('Missing fixture targets');
    expect((await fx.request(fx.targetPath + '/select', { destination: foreign, expectedSelectionVersion: 0 }, headers)).status).toBe(503);
    const destination = keyOfTarget(target);
    const selected = await jsonData(await fx.request(fx.targetPath + '/select',
      { destination, expectedSelectionVersion: choices.selectionVersion }, headers), scopedAgentTargetsSchema);
    expect(selected).toMatchObject({ selectedTarget: destination, selectionState: 'selected' });
    const saved = await fx.comment('Only the background worktree may receive this');
    const send = await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent', { ...saved.input, destination }, headers);
    expect(send.status).toBe(200);
    await vi.waitFor(() => expect(sent).toEqual([background.address]));
    // The same chat appearing in another copy cannot satisfy a saved worktree selection.
    copies.set('background', second.workingCopyId);
    expect(await fx.targets(refreshing)).toMatchObject({ selectionState: 'stale' });
    expect((await listOther(refreshing)).targets.map(row => row.targetRef)).toContain(background.address);
    const stranded = await fx.comment('Never follow a moved worktree into a different copy');
    const rejected = await fx.request('/api/comments/' + stranded.thread.id + '/dispatch-agent', { ...stranded.input, destination }, headers);
    expect(rejected.status).toBe(200);
    await vi.waitFor(async () => expect(await fx.statuses(stranded.thread.id)).toMatchObject([
      { dispatch: { destination, delivery: { status: 'failed', code: 'target_unavailable' } } },
    ]));
    expect(sent).toEqual([background.address]);
  } finally { await fx.close(); }
});
