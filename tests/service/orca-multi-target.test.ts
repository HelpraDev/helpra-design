import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { z } from 'zod';
import { agentDeliveryReceiptSchema, agentRuntimeStatusHeader, scopedAgentTargetsSchema } from '../../src/contracts/agent-delivery.js';
import { sessionIdeHeader } from '../../src/contracts/agent-providers.js';
import { agentTargetsSchema } from '../../src/contracts/agent-targets.js';
import { DesignError } from '../../src/contracts/common.js';
import { orcaWorktreeInstance } from '../../src/service/agent/orca-editor-tabs.js';
import { atomicProjectWrite } from '../../src/project/paths.js';
import { agentTargetIdentity, keyOfTarget } from '../../src/shared/agent-dispatch.js';
import { botChats, botName, botSession, multiOrcaFixture, secondBot, twoOrcaBots } from '../fixtures/multi-orca.js';
import { baseRuntimeAgentTargetsSchema, legacyScopedAgentTargetsSchema } from '../fixtures/legacy-agent-targets.js';
import { agentFixture, electron, jsonData } from './agent-harness.js';

const headers = { 'User-Agent': electron, [sessionIdeHeader]: 'orca', 'Cache-Control': 'no-cache' };
const autoHeaders = { ...headers, [sessionIdeHeader]: 'auto', [agentRuntimeStatusHeader]: '2' };
const receipt = z.object({ dispatch: agentDeliveryReceiptSchema });

async function setup(mode: 'terminal' | 'bot') {
  const orca = multiOrcaFixture(mode);
  const fx = await agentFixture({ orcaCommand: orca.run }, { DESIGN_T3_ENABLED: '0' });
  orca.state.origin = fx.control();
  orca.state.workingCopyId = fx.workingCopyId;
  return { fx, orca };
}

test('keeps both writable terminal recipients identifiable across focus and across matching active workspaces', async () => {
  const { fx, orca } = await setup('terminal');
  try {
    const first = await fx.targets(headers);
    expect(first).toMatchObject({ selectedTarget: null, selectionState: 'none' });
    expect(first.targets.map(item => item.targetRef)).toEqual(['term_designer', 'term_reviewer']);
    expect(new Set(first.targets.map(item => item.label)).size).toBe(2);
    const second = first.targets[1];
    if (!second) throw new Error('Missing second terminal');
    const destination = keyOfTarget(second);
    const selected = await fx.request(fx.targetPath + '/select', { destination, expectedSelectionVersion: first.selectionVersion }, headers);
    expect(await jsonData(selected, scopedAgentTargetsSchema)).toMatchObject({ selectedTarget: destination, selectionState: 'selected' });
    orca.state.terminalFocus = 'reviewer';
    orca.state.reverse = true;
    const refreshed = await fx.targets(headers);
    expect(refreshed).toMatchObject({ selectedTarget: destination, selectionState: 'selected' });
    expect(refreshed.targets.map(agentTargetIdentity).sort()).toEqual(first.targets.map(agentTargetIdentity).sort());
    const saved = await fx.comment('Send to the selected terminal');
    await jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent', { ...saved.input, destination }, headers), receipt);
    await vi.waitFor(() => expect(orca.sent).toHaveLength(1));
    expect(orca.sent[0]?.args).toContain('term_reviewer');
    expect(orca.sent[0]?.args).not.toContain('--chat');

    orca.state.reverse = false;
    orca.state.twoWorkspaces = true;
    expect((await fx.targets(headers)).targets.map(item => item.project.label)).toEqual(['Studio 1', 'Studio 2']);
  } finally { await fx.close(); }
});

test('lists each open chat of one bot and addresses the chosen chat for a comment, reply and pool', async () => {
  const { fx, orca } = await setup('bot');
  try {
    const initial = await fx.targets(headers);
    const [home, chosen] = initial.targets;
    const chat = botChats[1];
    if (!home || !chosen || !chat) throw new Error('Missing bot chats');
    expect(chosen.state).toBe('busy');
    expect(initial).toMatchObject({ selectedTarget: keyOfTarget(home), selectionState: 'default' });
    expect(initial.targets.map(target => [target.targetRef, target.label])).toEqual(
      botChats.filter(item => !item.closed).map(item => [botSession(item.id), botName + ' · ' + item.title]),
    );
    expect(orca.reads).toEqual([['bot', 'chats', '--bot', botName, '--json']]);
    const legacy = await jsonData(await fx.request('/api/agent-targets', undefined, headers, false), agentTargetsSchema);
    expect(legacy.activeIdeTargets.map(item => item.currentAgent.targetRef)).toEqual(initial.targets.map(item => item.targetRef));
    const destination = keyOfTarget(chosen);
    const now = await jsonData(await fx.request(fx.targetPath + '/select', {
      destination, expectedSelectionVersion: initial.selectionVersion,
    }, headers), scopedAgentTargetsSchema);
    expect(now).toMatchObject({ selectedTarget: destination, selectionState: 'selected' });

    const saved = await fx.comment('Direct comment text');
    const reply = await fx.execute('design_reply_comment', {
      workingCopyId: fx.workingCopyId, threadId: saved.thread.id, expectedThreadVersion: saved.thread.threadVersion, body: 'Reply text',
    });
    const replyId = reply.messages.at(-1)?.id;
    const send = (messageId: string | undefined) =>
      fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent', { ...saved.input, messageId, destination }, headers)
        .then(response => jsonData(response, receipt));
    await send(saved.input.messageId);
    await vi.waitFor(async () => expect((await fx.statuses(saved.thread.id))[0]?.dispatch.delivery).toMatchObject({ status: 'accepted' }));
    await send(replyId);
    await vi.waitFor(async () => expect((await fx.statuses(saved.thread.id))[1]?.dispatch.delivery).toMatchObject({ status: 'accepted' }));

    const pooled = await fx.comment('Comment pool text');
    orca.reads.length = 0;
    const request = await fx.request('/api/working-copies/' + fx.workingCopyId + '/canvas-tasks', {
      operationId: randomUUID(), expectedRevision: fx.contentRevision, canvasId: 'canvas-landing',
      destination, threads: [{ threadId: pooled.thread.id, expectedThreadVersion: pooled.thread.threadVersion }],
    }, headers);
    expect((await jsonData(request, receipt)).dispatch.delivery).toMatchObject({ status: 'accepted' });
    expect(orca.reads).toEqual([['bot', 'chats', '--bot', botName, '--json']]);

    expect(orca.sent.map(item => item.body)).toEqual(['Direct comment text', 'Reply text', 'Comment pool text'].map(text => expect.stringContaining(text)));
    expect(orca.sent.map(({ args }) => args.slice(0, 10))).toEqual(Array.from({ length: 3 }, () => [
      'orchestration', 'send', '--from', 'helpra-design', '--to', 'bot:' + botName, '--chat', chat.id, '--type', 'handoff',
    ]));
    orca.state.openSecond = false;
    expect(await fx.targets(headers)).toMatchObject({
      selectedTarget: destination, selectionState: 'stale', targets: [home, initial.targets[2]],
    });
    expect(orca.sent).toHaveLength(3);
  } finally { await fx.close(); }
});

test('requires a choice when the active bot workspace has two open child chats and no open Home chat', async () => {
  const { fx, orca } = await setup('bot');
  try {
    orca.state.homeOpen = false;
    const result = await fx.targets(headers);
    expect(result).toMatchObject({ selectedTarget: null, selectionState: 'none' });
    expect(result.targets).toHaveLength(2);
  } finally { await fx.close(); }
});

test('follows the active editor browser until a recipient is pinned and resumes after clearing it', async () => {
  const orca = twoOrcaBots();
  const fx = await agentFixture({ orcaCommand: orca.run }, { DESIGN_T3_ENABLED: '0' });
  try {
    const copy = fx.workingCopyId;
    Object.assign(orca.state, { origin: fx.control(), designCopy: copy, researchCopy: copy, browserFocus: 'research' });
    const first = await fx.targets(autoHeaders);
    expect(first).toMatchObject({ selectionState: 'default', currentOrcaLabel: secondBot.name,
      selectedTarget: { targetRef: botSession(secondBot.id) } });
    expect(await fx.targets(headers)).not.toHaveProperty('currentOrcaLabel');
    const pinned = await jsonData(await fx.request(fx.targetPath + '/select', {
      destination: first.selectedTarget, expectedSelectionVersion: first.selectionVersion,
    }, autoHeaders), scopedAgentTargetsSchema);
    orca.state.browserFocus = 'design';
    expect(await fx.targets(autoHeaders)).toMatchObject({
      selectionState: 'selected', selectedTarget: first.selectedTarget, currentOrcaLabel: botName,
    });
    const resumed = await jsonData(await fx.request(fx.targetPath + '/select', {
      destination: null, expectedSelectionVersion: pinned.selectionVersion,
    }, autoHeaders), scopedAgentTargetsSchema);
    const destination = resumed.selectedTarget;
    const home = botChats[0];
    if (!home || !destination) throw new Error('Missing the design Home target');
    expect(resumed).toMatchObject({ selectionState: 'default', selectedTarget: { targetRef: botSession(home.id) } });
    const saved = await fx.comment('Send to the active browser recipient');
    await jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent', { ...saved.input, destination }, autoHeaders), receipt);
    await vi.waitFor(() => expect(orca.sent[0]).toEqual(expect.arrayContaining(['--to', 'bot:' + botName, '--chat', home.id])));

    orca.state.browserFocus = 'research';
    const pooled = await fx.comment('Follow browser focus when delivering the pool');
    const pool = {
      operationId: randomUUID(), expectedRevision: fx.contentRevision, canvasId: 'canvas-landing',
      threads: [{ threadId: pooled.thread.id, expectedThreadVersion: pooled.thread.threadVersion }],
    };
    const poolPath = '/api/working-copies/' + copy + '/canvas-tasks';
    expect((await fx.request(poolPath, { ...pool, destination }, autoHeaders)).status).toBe(503);
    const { selectedTarget: current } = await fx.targets(autoHeaders);
    const delivered = await jsonData(await fx.request(poolPath, { ...pool, destination: current }, autoHeaders), receipt);
    expect(delivered.dispatch.delivery).toMatchObject({ status: 'accepted' });
    expect(orca.sent).toHaveLength(2);
    expect(orca.sent[1]).toEqual(expect.arrayContaining(['--to', 'bot:' + secondBot.name, '--chat', secondBot.id]));

    orca.state.browserFocus = 'unrelated';
    const unresolved = await fx.targets(autoHeaders);
    expect(unresolved).toMatchObject({ selectionState: 'none', selectedTarget: null });
    expect(unresolved.currentOrcaLabel).toBeUndefined();
  } finally { await fx.close(); }
});

test('requires an explicit choice when the active Orca worktree has a suspended tab for another copy', async () => {
  const orca = twoOrcaBots();
  const fx = await agentFixture({ orcaCommand: orca.run }, { DESIGN_T3_ENABLED: '0' });
  try {
    Object.assign(orca.state, { origin: fx.control(), designCopy: fx.workingCopyId, researchCopy: fx.workingCopyId,
      browserFocus: 'unrelated', researchForeignTab: true });
    const { selectedTarget: destination } = await fx.targets(autoHeaders);
    if (!destination) throw new Error('Missing unique fallback target');

    orca.state.browserFocus = 'research';
    const ambiguous = await fx.targets(autoHeaders);
    expect(ambiguous).toMatchObject({ selectedTarget: null, selectionState: 'none', targets: [destination] });
    expect(ambiguous.currentOrcaLabel).toBeUndefined();
    const saved = await fx.comment('Do not send to the background workspace');
    await jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent', { ...saved.input, destination }, autoHeaders), receipt);
    await vi.waitFor(async () => expect((await fx.statuses(saved.thread.id))[0]?.dispatch.delivery)
      .toMatchObject({ status: 'failed', code: 'target_unavailable' }));
    expect(orca.sent).toEqual([]);
  } finally { await fx.close(); }
});

test('Chromium with a local bridge requires an explicit choice even when Orca cached its current editor', async () => {
  const orca = twoOrcaBots();
  const fx = await agentFixture({ orcaCommand: orca.run }, { DESIGN_T3_ENABLED: '0' });
  try {
    const origin = fx.control();
    Object.assign(orca.state, { origin, designCopy: fx.workingCopyId, researchCopy: fx.workingCopyId, browserFocus: 'research' });
    await atomicProjectWrite(fx.stateDir, 'local-ide-bridge.json', JSON.stringify({ origin, expires: Date.now() + 60_000 }), true);
    const embedded = { 'User-Agent': electron, [agentRuntimeStatusHeader]: '2' };
    const chromium = { ...embedded, 'User-Agent': 'Chrome/140.0.0.0' };
    const current = await fx.targets(embedded);
    expect(current).toMatchObject({ currentOrcaLabel: secondBot.name, selectionState: 'default' });
    const external = await fx.targets(chromium);
    expect(external).toMatchObject({ selectedTarget: null, selectionState: 'none', targets: current.targets });
    expect(external.currentOrcaLabel).toBeUndefined();
    expect(await fx.targets(embedded)).toMatchObject({ currentOrcaLabel: secondBot.name, selectedTarget: current.selectedTarget });
  } finally { await fx.close(); }
});

test.each([
  ['comment', 'browser focus', 1], ['pool', 'browser focus', 1],
  ['comment', 'eligible chats', 1], ['pool', 'eligible chats', 1],
  ['comment', 'eligible chats', 2], ['pool', 'eligible chats', 2],
] as const)('fences an automatic %s when %s changes during roster discovery %i', async (mode, change, pass) => {
  const orca = twoOrcaBots();
  const fx = await agentFixture({ orcaCommand: orca.run }, { DESIGN_T3_ENABLED: '0' });
  let enter!: () => void;
  let resume!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const paused = new Promise<void>(resolve => { resume = resolve; });
  try {
    const copy = fx.workingCopyId;
    const origin = fx.control();
    const chromium = change === 'eligible chats';
    Object.assign(orca.state, { origin, designCopy: copy, researchCopy: copy, browserFocus: 'design', researchChatOpen: !chromium });
    const browser = chromium ? { ...autoHeaders, 'User-Agent': 'Chrome/140.0.0.0' } : autoHeaders;
    if (chromium) await atomicProjectWrite(fx.stateDir, 'local-ide-bridge.json', JSON.stringify({ origin, expires: Date.now() + 60_000 }), true);
    const { selectedTarget: destination } = await fx.targets(browser);
    expect(destination?.targetRef).toBe(botSession(botChats[0]!.id));
    const tabs = await orca.run(['tab', 'list']);
    const saved = await fx.comment('Hold this delivery while the bot roster is read');
    let reads = 0;
    orca.hooks.beforeBotRoster = async bot => {
      if (bot !== botName || ++reads !== pass) return;
      delete orca.hooks.beforeBotRoster;
      enter();
      await paused;
    };
    const sending = mode === 'comment'
      ? fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent', { ...saved.input, destination }, browser)
      : fx.request('/api/working-copies/' + copy + '/canvas-tasks', {
        operationId: randomUUID(), expectedRevision: fx.contentRevision, canvasId: 'canvas-landing', destination,
        threads: [{ threadId: saved.thread.id, expectedThreadVersion: saved.thread.threadVersion }],
      }, browser);
    await entered;
    if (chromium) {
      orca.state.researchChatOpen = true;
      expect(await orca.run(['tab', 'list'])).toEqual(tabs);
      const fresh = await fx.targets(browser);
      expect(fresh).toMatchObject({ selectionState: 'none', selectedTarget: null });
      expect(fresh.targets).toHaveLength(2);
    } else orca.state.browserFocus = 'research';
    resume();
    const result = await jsonData(await sending, receipt);
    const failed = { phase: 'settled', status: 'failed', code: 'target_changed' };
    if (mode === 'pool') expect(result.dispatch.delivery).toMatchObject(failed);
    else await vi.waitFor(async () => expect((await fx.statuses(saved.thread.id))[0]?.dispatch.delivery).toMatchObject(failed));
    expect(orca.sent).toEqual([]);
    if (!chromium) expect(await fx.targets(browser)).toMatchObject({ currentOrcaLabel: secondBot.name, selectionState: 'default' });
  } finally { resume(); await fx.close(); }
});

test('exposes a persisted restoration only to runtime status v2 on GET and POST', async () => {
  const { fx } = await setup('bot');
  try {
    const { selectedTarget: destination, selectionVersion } = await fx.targets(autoHeaders);
    const orcaRestoration = { id: randomUUID(), generation: 'saved-generation' };
    const selected = await fx.request(fx.targetPath + '/select', {
      destination, expectedSelectionVersion: selectionVersion, restoreLegacyOrca: true, orcaRestoration,
    }, autoHeaders);
    expect(await jsonData(selected, scopedAgentTargetsSchema)).toMatchObject({ orcaRestoration, selectionState: 'selected' });
    expect(await fx.targets(autoHeaders)).toMatchObject({ orcaRestoration });
    for (const { responseSchema, browser } of [
      { responseSchema: baseRuntimeAgentTargetsSchema, browser: { ...headers, [agentRuntimeStatusHeader]: '1' } },
      { responseSchema: legacyScopedAgentTargetsSchema, browser: headers },
    ]) {
      const data = await jsonData(await fx.request(fx.targetPath, undefined, browser), responseSchema);
      expect(data.selectedTarget).toEqual(destination);
      const changed = await fx.request(fx.targetPath + '/select', {
        requested: false, expectedSelectionVersion: data.selectionVersion,
      }, browser);
      expect(await jsonData(changed, responseSchema)).toMatchObject({ selectedTarget: destination, requested: false });
      expect(await fx.targets(autoHeaders)).toMatchObject({ orcaRestoration });
    }
  } finally { await fx.close(); }
});

test('HTTP dispatch fences a different working copy bot and preserves an explicit design bot across focus', async () => {
  const orca = twoOrcaBots();
  const fx = await agentFixture({ orcaCommand: orca.run }, { DESIGN_T3_ENABLED: '0' });
  try {
    const research = await fx.execute('design_create_project', { operationId: randomUUID(), name: 'Research', template: 'empty' });
    Object.assign(orca.state, { origin: fx.control(), designCopy: fx.workingCopyId, researchCopy: research.workingCopyId, focused: 'research' });
    const home = botChats[0];
    if (!home) throw new Error('Missing design Home fixture');
    const design = {
      providerId: 'orca', instanceId: orcaWorktreeInstance('design', fx.workingCopyId), targetRef: botSession(home.id),
    } as const;
    const other = { ...design, instanceId: orcaWorktreeInstance('research', research.workingCopyId), targetRef: botSession(secondBot.id) };
    // Read both copies without a revalidation header so discovery-cache leakage is detectable.
    const ua = { 'User-Agent': electron };
    const researchTargets = await jsonData(await fx.request('/api/working-copies/' + research.workingCopyId + '/agent-targets', undefined, ua),
      scopedAgentTargetsSchema);
    expect(researchTargets.selectedTarget).toEqual(other);
    const initial = await fx.targets(ua);
    expect(initial).toMatchObject({ selectedTarget: design, selectionState: 'default', targets: [{ ...design, project: { match: 'exact' } }] });

    const rejected = await fx.comment('Reject delivery to the wrong bot');
    const path = '/api/comments/' + rejected.thread.id + '/dispatch-agent';
    await jsonData(await fx.request(path, { ...rejected.input, destination: other }, headers), receipt);
    await vi.waitFor(async () => expect((await fx.statuses(rejected.thread.id))[0]?.dispatch.delivery)
      .toMatchObject({ phase: 'settled', status: 'failed', code: 'target_unavailable' }));
    expect(orca.sent).toEqual([]);

    orca.state.focused = 'design';
    const selected = await jsonData(await fx.request(fx.targetPath + '/select', {
      destination: design, expectedSelectionVersion: initial.selectionVersion,
    }, headers), scopedAgentTargetsSchema);
    expect(selected).toMatchObject({ selectedTarget: design, selectionState: 'selected' });

    orca.state.focused = 'research';
    expect(await fx.targets(headers)).toMatchObject({ selectedTarget: design, selectionState: 'selected' });
    const approved = await fx.comment('Send to the verified design editor');
    await jsonData(await fx.request('/api/comments/' + approved.thread.id + '/dispatch-agent', { ...approved.input, destination: design }, headers), receipt);
    await vi.waitFor(async () => expect((await fx.statuses(approved.thread.id))[0]?.dispatch.delivery)
      .toMatchObject({ phase: 'settled', status: 'accepted' }));
    expect(orca.sent).toEqual([expect.arrayContaining(['--to', 'bot:' + botName, '--chat', home.id])]);

    orca.state.designEditorOpen = false;
    expect(await fx.targets(headers)).toMatchObject({ selectedTarget: design, selectionState: 'stale', targets: [] });
    const another = await fx.comment('The only focused bot owns another copy');
    const legacy = await fx.request('/api/comments/' + another.thread.id + '/dispatch-agent', { ...another.input, ideId: 'orca' }, ua, false);
    expect((await legacy.json()).data).toMatchObject({ dispatch: { status: 'failed' } });
    expect(orca.sent).toHaveLength(1);
  } finally { await fx.close(); }
});

test.each(['auto', 'orca'])('an unscoped editor requires explicit selection even with one visible Orca Home in %s', async sessionIde => {
  const orca = twoOrcaBots();
  const fx = await agentFixture({ orcaCommand: orca.run }, { DESIGN_T3_ENABLED: '0' });
  try {
    Object.assign(orca.state, { origin: fx.control(), researchCopy: 'other-copy' });
    const requestHeaders = { ...headers, [sessionIdeHeader]: sessionIde };
    const initial = await fx.targets(requestHeaders);
    expect(initial).toMatchObject({ selectedTarget: null, selectionState: 'none', targets: [{ project: { match: 'unknown' } }] });
    const [target] = initial.targets;
    if (!target) throw new Error('The picker needs the unbound target');
    const destination = keyOfTarget(target);
    const saved = await fx.comment('No dispatch without an explicit selection');
    await jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent', { ...saved.input, destination }, requestHeaders), receipt);
    await vi.waitFor(async () => expect((await fx.statuses(saved.thread.id))[0]?.dispatch.delivery)
      .toMatchObject({ phase: 'settled', status: 'failed', code: 'target_unavailable' }));
    await jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent', { ...saved.input, retry: true }, requestHeaders), receipt);
    await vi.waitFor(async () => expect((await fx.statuses(saved.thread.id))[0]?.dispatch).toMatchObject({
      attempt: 2, delivery: { phase: 'settled', status: 'failed', code: 'target_unavailable' },
    }));
    expect(orca.sent).toEqual([]);
    expect(await jsonData(await fx.request(fx.targetPath + '/select', {
      destination, expectedSelectionVersion: initial.selectionVersion,
    }, requestHeaders), scopedAgentTargetsSchema)).toMatchObject({ selectedTarget: destination, selectionState: 'selected' });
    const explicit = await fx.comment('The explicit target can receive this');
    await jsonData(await fx.request('/api/comments/' + explicit.thread.id + '/dispatch-agent', { ...explicit.input, destination }, requestHeaders), receipt);
    await vi.waitFor(() => expect(orca.sent).toHaveLength(1));
  } finally { await fx.close(); }
});

test('a new Send rejects a moved editor while an older scan still sees the original copy', async () => {
  const orca = twoOrcaBots();
  let tabReads = 0;
  let releaseOld = () => {};
  let releaseDispatch = () => {};
  const old = new Promise<void>(resolve => { releaseOld = resolve; });
  const dispatch = new Promise<void>(resolve => { releaseDispatch = resolve; });
  const fx = await agentFixture({ orcaCommand: async args => {
    const snapshot = await orca.run(args);
    if (args[0] === 'tab' && args[1] === 'list') {
      const read = ++tabReads;
      if (read === 1) await old;
      if (read === 2) await dispatch;
    }
    return snapshot;
  } }, { DESIGN_T3_ENABLED: '0' });
  let older: ReturnType<typeof fx.targets> | undefined;
  try {
    const other = await fx.execute('design_create_project', { operationId: randomUUID(), name: 'Moved editor', template: 'empty' });
    Object.assign(orca.state, { origin: fx.control(), designCopy: fx.workingCopyId, researchCopy: other.workingCopyId });
    const home = botChats[0];
    if (!home) throw new Error('Missing design Home fixture');
    const destination = {
      providerId: 'orca', instanceId: orcaWorktreeInstance('design', fx.workingCopyId), targetRef: botSession(home.id),
    } as const;
    const saved = await fx.comment('Do not send after the editor moves');
    older = fx.targets(headers);
    await vi.waitFor(() => expect(tabReads).toBe(1));

    orca.state.designCopy = other.workingCopyId;
    await jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent', { ...saved.input, destination }, headers), receipt);
    await vi.waitFor(() => expect(tabReads).toBe(2), { timeout: 3000 });
    expect((await fx.statuses(saved.thread.id))[0]?.dispatch.delivery).toMatchObject({ phase: 'preparing' });
    releaseDispatch();
    await vi.waitFor(async () => expect((await fx.statuses(saved.thread.id))[0]?.dispatch.delivery)
      .toMatchObject({ phase: 'settled', status: 'failed', code: 'target_unavailable' }));

    releaseOld();
    expect(await older).toMatchObject({ selectedTarget: destination, selectionState: 'default' });
    expect(await fx.targets({ 'User-Agent': electron })).toMatchObject({ selectedTarget: null, targets: [] });
    expect(tabReads).toBe(3);
    expect(orca.sent).toEqual([]);
  } finally {
    releaseOld();
    releaseDispatch();
    await older?.catch(() => undefined);
    await fx.close();
  }
});

test.each(['open', 'closed', 'other working copy'])('Retry revalidates the original Orca chat after switching selection (%s)', async route => {
  const orca = multiOrcaFixture('bot');
  let attempts = 0;
  const fx = await agentFixture({ orcaCommand: async args => {
    if (args[0] === 'orchestration' && args[1] === 'send' && ++attempts === 1) {
      throw new DesignError('service_unavailable', 'Synthetic Orca delivery failure');
    }
    return orca.run(args);
  } }, { DESIGN_T3_ENABLED: '0' });
  try {
    orca.state.origin = fx.control();
    const initial = await fx.targets(headers);
    expect(initial).toMatchObject({ selectedTarget: null, selectionState: 'none' });
    const [home, original] = initial.targets;
    if (!home || !original) throw new Error('Missing open chats');
    expect(original.project.match).toBe('unknown');
    const destination = keyOfTarget(original);
    const next = keyOfTarget(home);
    const choose = (destination: typeof next, expectedSelectionVersion: number) =>
      fx.request(fx.targetPath + '/select', { destination, expectedSelectionVersion }, headers)
        .then(response => jsonData(response, scopedAgentTargetsSchema));
    const selected = await choose(destination, initial.selectionVersion);
    const saved = await fx.comment('Retry the original Orca recipient');
    const path = '/api/comments/' + saved.thread.id + '/dispatch-agent';
    await jsonData(await fx.request(path, { ...saved.input, destination }, headers), receipt);
    await vi.waitFor(async () => expect((await fx.statuses(saved.thread.id))[0]?.dispatch).toMatchObject({
      destination, attempt: 1, delivery: { phase: 'settled', status: 'failed', code: 'delivery_failed', retryable: true },
    }));
    expect(await choose(next, selected.selectionVersion)).toMatchObject({ selectedTarget: next, selectionState: 'selected' });
    if (route === 'closed') orca.state.openSecond = false;
    if (route === 'other working copy') {
      const other = await fx.execute('design_create_project', { operationId: randomUUID(), name: 'Other editor', template: 'empty' });
      orca.state.workingCopyId = other.workingCopyId;
    }

    const retry = () => fx.request(path, { ...saved.input, retry: true }, headers).then(response => jsonData(response, receipt));
    const settled = (attempt: number, delivery: Record<string, unknown>) => vi.waitFor(async () => {
      expect((await fx.statuses(saved.thread.id))[0]?.dispatch).toMatchObject({ destination, attempt, delivery: { phase: 'settled', ...delivery } });
    });
    await retry();
    if (route !== 'open') {
      await settled(2, { status: 'failed', code: 'target_unavailable' });
      expect(attempts).toBe(1);
      expect(orca.sent).toEqual([]);
      orca.state.openSecond = true;
      orca.state.workingCopyId = '';
      await retry();
    }
    await settled(route === 'open' ? 2 : 3, { status: 'accepted', externalMessageId: 'fixture-mail-1' });
    expect(attempts).toBe(2);
    expect(orca.sent.map(({ args }) => args.slice(4, 8))).toEqual([['--to', 'bot:' + botName, '--chat', botChats[1]?.id]]);
    expect((await fx.targets(headers)).selectedTarget).toEqual(next);
  } finally { await fx.close(); }
});
