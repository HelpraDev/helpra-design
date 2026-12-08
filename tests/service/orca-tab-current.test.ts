import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { z } from 'zod';
import { agentDeliveryReceiptSchema, agentRuntimeStatusHeader, agentSelectionScopeHeader, scopedAgentTargetsSchema } from '../../src/contracts/agent-delivery.js';
import { orcaBrowserContextHeader, orcaCurrentDeliveryHeader, orcaLegacyEnrollment, orcaModernEnrollment, orcaPageEnrollmentHeader, orcaPageProofHeader,
  orcaPageProofSchema, orcaTabMarkerParam, orcaTabTitleSuffix } from '../../src/contracts/orca-browser-context.js';
import { uiSessionHeader } from '../../src/contracts/ui-session.js';
import { currentOrcaEditors, legacyOrcaEditor, markedOrcaEditor } from '../../src/service/agent/orca-editor-tabs.js';
import { OrcaPageOwners } from '../../src/service/agent/orca-page-owners.js';
import type { OrcaCommand } from '../../src/service/agent/orca.js';
import { atomicProjectWrite } from '../../src/project/paths.js';
import { designer, orcaBotHomesFixture, pd } from '../fixtures/orca-bot-homes.js';
import { botChats, twoOrcaBots } from '../fixtures/multi-orca.js';
import { agentFixture, electron, jsonData } from './agent-harness.js';

const receipt = z.object({ dispatch: agentDeliveryReceiptSchema });
const nativeHome = { providerId: 'host', instanceId: 'orca-host', targetRef: 'orca_session_id:pd-home' };
const legacyClient = () => ({ 'User-Agent': electron, [uiSessionHeader]: randomUUID(), [agentRuntimeStatusHeader]: '2' });
const legacyProbe = () => ({ ...legacyClient(), [orcaBrowserContextHeader]: 'external', [orcaPageEnrollmentHeader]: 'pending' });
const titleAttempt = (challenge: string) => `${randomUUID()}.${challenge}`;
const noOrca = { selectedTarget: null, targets: [] };

test('an Electron probe can use one legacy editor for the requested copy through Current delivery', async () => {
  const orca = twoOrcaBots();
  const fx = await agentFixture({ orcaCommand: orca.run }, { DESIGN_T3_ENABLED: '0' });
  try {
    Object.assign(orca.state, { origin: fx.control(), designCopy: fx.workingCopyId, researchCopy: 'another-copy', focused: 'research' });
    const headers = legacyProbe();
    const privateTitle = randomUUID();
    const challenge = titleAttempt(privateTitle);
    orca.hooks.designEditorTitle = async () => 'Helpra Design';
    expect(await fx.targets(headers)).toMatchObject(noOrca);
    const unverified = await fx.request(fx.targetPath, undefined, { ...headers, [orcaPageEnrollmentHeader]: challenge });
    expect(unverified.headers.get(orcaPageEnrollmentHeader)).toBeNull();
    expect(await jsonData(unverified, scopedAgentTargetsSchema)).toMatchObject(noOrca);
    orca.hooks.designEditorTitle = async () => 'Helpra Design' + orcaTabTitleSuffix(privateTitle);
    const discovery = await fx.request(fx.targetPath, undefined, { ...headers, [orcaPageEnrollmentHeader]: challenge });
    expect(discovery.headers.get(orcaPageEnrollmentHeader)).toBe(orcaLegacyEnrollment);
    expect(discovery.headers.get(orcaPageProofHeader)).toBeNull();
    const { selectedTarget: destination, selectionState } = await jsonData(discovery, scopedAgentTargetsSchema);
    expect({ selectionState, destination }).toMatchObject({ selectionState: 'default',
      destination: { targetRef: 'orca_session_id:' + botChats[0]?.id } });
    expect((await fx.request(fx.targetPath, undefined, { ...headers, [orcaBrowserContextHeader]: 'legacy' })).status).toBe(400);

    for (const recovering of ['recovering', `${challenge}.recovering`]) {
      const result = await fx.request(fx.targetPath, undefined, { ...headers, [orcaPageEnrollmentHeader]: recovering });
      expect(result.headers.get(orcaPageProofHeader)).toBeNull();
      expect(await jsonData(result, scopedAgentTargetsSchema)).toMatchObject({ selectedTarget: null, targets: [] });
    }

    const latest = { ...headers, [orcaCurrentDeliveryHeader]: '1' };
    const note = await fx.comment('Deliver only to the legacy editor for the requested copy');
    await jsonData(await fx.request('/api/comments/' + note.thread.id + '/dispatch-agent', { ...note.input, destination }, latest), receipt);
    await vi.waitFor(async () => expect((await fx.statuses(note.thread.id))[0]?.dispatch.delivery).toMatchObject({ status: 'accepted' }));
    expect(orca.sent.map(args => args[args.indexOf('--chat') + 1])).toEqual([botChats[0]?.id]);

    orca.state.researchCopy = fx.workingCopyId;
    expect(await fx.targets(headers)).toMatchObject({ selectedTarget: null, targets: [] });
    const ambiguous = await fx.comment('Do not follow a legacy active tab when both show this copy');
    const response = await fx.request('/api/comments/' + ambiguous.thread.id + '/dispatch-agent', { ...ambiguous.input, destination }, latest);
    expect(response.status).toBe(503);
    expect(orca.sent).toHaveLength(1);

    orca.state.designEditorOpen = false;
    expect(await fx.targets(headers)).toMatchObject(noOrca);
    const replacement = await fx.comment('Do not rebind Current to the remaining worktree');
    expect((await fx.request('/api/comments/' + replacement.thread.id + '/dispatch-agent',
      { ...replacement.input, destination }, latest)).status).toBe(503);
    expect(orca.sent).toHaveLength(1);
  } finally { await fx.close(); }
});

test('legacy fallback rejects unloaded, marked, mixed, and incomplete modern tab snapshots', () => {
  const origin = 'http://127.0.0.1:5444';
  const editor = { url: origin + '/?workingCopyId=copy', worktreeId: 'design', loaded: true, active: false };
  const resolve = (...tabs: Parameters<typeof legacyOrcaEditor>[0]) => legacyOrcaEditor(tabs, origin, 'copy');
  expect(resolve(editor)).toBe(editor);
  expect(resolve({ ...editor, loaded: false })).toBeUndefined();
  expect(resolve({ ...editor, url: editor.url + '&' + orcaTabMarkerParam + '=' + randomUUID() })).toBeUndefined();
  const incomplete = { ...editor, browserPageId: randomUUID() };
  expect(resolve(incomplete)).toBeUndefined();
  expect(resolve(editor, { ...incomplete, url: origin + '/?workingCopyId=other' })).toBeUndefined();
  for (const copy of ['copy', 'other']) {
    const duplicate = { ...editor, url: editor.url + '&workingCopyId=' + copy, worktreeId: 'research' };
    expect(resolve(editor, duplicate)).toBeUndefined();
    expect(resolve(duplicate)).toBeUndefined();
  }
  expect(resolve(editor, { ...editor, url: origin + '/projects?' + orcaTabMarkerParam + '=' + randomUUID() })).toBeUndefined();
  expect(resolve(editor, { ...editor, url: 'http://outside.example/projects?' + orcaTabMarkerParam + '=' + randomUUID() })).toBe(editor);
});

function reportMarker(orca: ReturnType<typeof orcaBotHomesFixture>, bot: string, marker: string, page?: string) {
  orca.bindPage(bot, value => {
    const url = new URL(value);
    url.searchParams.set(orcaTabMarkerParam, marker);
    return url.href;
  }, page);
}

async function enrollPage(fx: Awaited<ReturnType<typeof agentFixture>>, orca: ReturnType<typeof orcaBotHomesFixture>,
  bot: string, marker = randomUUID(), page?: string, session: string = randomUUID()) {
  const challenge = randomUUID();
  orca.bindPage(bot, value => value, page, async () => orcaTabTitleSuffix(challenge));
  const headers = { 'User-Agent': electron, [uiSessionHeader]: session, [orcaBrowserContextHeader]: 'external',
    [agentRuntimeStatusHeader]: '2', [agentSelectionScopeHeader]: '1', 'Cache-Control': 'no-cache' };
  const response = await fx.request(fx.targetPath, undefined, { ...headers, [orcaPageEnrollmentHeader]: `${marker}.${challenge}` });
  const proof = orcaPageProofSchema.parse(response.headers.get(orcaPageProofHeader));
  reportMarker(orca, bot, marker, orca.documents.get(bot)?.page);
  return { ...headers, [orcaBrowserContextHeader]: marker, [orcaPageProofHeader]: proof };
}

async function enrollLegacyDesigner(fx: Awaited<ReturnType<typeof agentFixture>>, orca: ReturnType<typeof orcaBotHomesFixture>) {
  const headers = legacyProbe();
  const challenge = randomUUID();
  orca.hooks.legacyTabTitle = worktreeId => worktreeId.endsWith('/helpra-works-designer') ? orcaTabTitleSuffix(challenge) : undefined;
  const response = await fx.request(fx.targetPath, undefined, { ...headers, [orcaPageEnrollmentHeader]: titleAttempt(challenge) });
  expect(response.headers.get(orcaPageEnrollmentHeader)).toBe(orcaLegacyEnrollment);
  return headers;
}

async function setup(wrap?: (run: OrcaCommand) => OrcaCommand) {
  const orca = orcaBotHomesFixture();
  const fx = await agentFixture({ orcaCommand: wrap?.(orca.run) ?? orca.run }, { DESIGN_T3_ENABLED: '0' });
  Object.assign(orca.state, { origin: fx.control(), copy: fx.workingCopyId, designerScoped: true, designerActive: true, designerHomeOnly: true });
  try {
    const product = await enrollPage(fx, orca, pd);
    const design = await enrollPage(fx, orca, designer);
    orca.commands.length = 0;
    return { fx, orca, product, design };
  } catch (error) {
    await fx.close();
    throw error;
  }
}

async function externalBrowser(fx: Awaited<ReturnType<typeof agentFixture>>) {
  const origin = fx.control();
  await atomicProjectWrite(fx.stateDir, 'local-ide-bridge.json', JSON.stringify({ origin, expires: Date.now() + 60_000 }), true);
  return { 'User-Agent': 'Chrome/140.0.0.0', [orcaBrowserContextHeader]: 'external',
    [agentRuntimeStatusHeader]: '2', 'Cache-Control': 'no-cache' };
}

test('resolves the same editor route by its URL markers and keeps explicit pins tab-scoped', async () => {
  const { fx, orca, product, design } = await setup();
  try {
    const [a, b] = await Promise.all([fx.targets(product), fx.targets(design)]);
    expect(a).toMatchObject({ currentOrcaLabel: pd, selectionState: 'default', selectedTarget: { targetRef: 'orca_session_id:pd-home' } });
    expect(b).toMatchObject({ currentOrcaLabel: designer, selectionState: 'default', selectedTarget: { targetRef: 'orca_session_id:designer-home' } });
    const choose = (destination: typeof b.selectedTarget, expectedSelectionVersion: number) =>
      fx.request(fx.targetPath + '/select', { destination, expectedSelectionVersion }, product)
        .then(response => jsonData(response, scopedAgentTargetsSchema));
    const pinned = await choose(b.selectedTarget, a.selectionVersion);
    expect(pinned).toMatchObject({ currentOrcaLabel: pd, selectionState: 'selected', selectedTarget: b.selectedTarget });
    expect(await fx.targets(design)).toEqual(b);
    expect(await choose(null, pinned.selectionVersion)).toMatchObject({ selectionState: 'default', selectedTarget: a.selectedTarget });
    Object.assign(orca.state, { pdActive: true, designerActive: false });
    expect(await fx.targets(design)).toEqual(b);
    expect(await fx.targets({ ...product, [orcaBrowserContextHeader]: randomUUID() })).toMatchObject({
      selectionState: 'none', selectedTarget: null,
    });
  } finally { await fx.close(); }
});

test('resolves Current for comment, pool and approval dispatch at send time and keeps receipts pinned', async () => {
  const { fx, orca, product } = await setup();
  try {
    const { selectedTarget: destination } = await fx.targets(product);
    expect(destination).toMatchObject({ targetRef: 'orca_session_id:pd-home' });
    const saved = await fx.comment('Comment prepared before changing the active chat');
    const pooled = await fx.comment('Pool prepared before changing the active chat');
    const approval = await fx.approval();
    const note = await fx.materialize(approval.request);
    orca.state.pdActiveChat = 'pd-review';
    const latest = { ...product, [orcaCurrentDeliveryHeader]: '1' };

    const send = (threadId: string, messageId: string) => fx.request('/api/comments/' + threadId + '/dispatch-agent', {
      workingCopyId: fx.workingCopyId, messageId, destination: nativeHome,
    }, latest).then(response => jsonData(response, receipt));
    const direct = await send(saved.thread.id, saved.input.messageId);
    expect(direct.dispatch.destination.targetRef).toBe('orca_session_id:pd-review');
    expect((await send(note.threadId, note.messageId)).dispatch.destination).toEqual(direct.dispatch.destination);

    const pool = {
      operationId: randomUUID(), expectedRevision: fx.contentRevision, canvasId: 'canvas-landing', destination: nativeHome,
      threads: [{ threadId: pooled.thread.id, expectedThreadVersion: pooled.thread.threadVersion }],
    };
    const batch = () => fx.request('/api/working-copies/' + fx.workingCopyId + '/canvas-tasks', pool, latest)
      .then(response => jsonData(response, receipt));
    const delivered = await batch();
    expect(delivered.dispatch).toMatchObject({ destination: direct.dispatch.destination, delivery: { status: 'accepted' } });
    await vi.waitFor(() => expect(orca.sent.map(args => args.slice(4, 8))).toEqual(Array.from({ length: 3 }, () =>
      ['--to', 'bot:' + pd, '--chat', 'pd-review'])));

    orca.state.pdActiveChat = 'pd-home';
    expect((await fx.targets(product)).selectedTarget).toEqual(destination);
    expect(await batch()).toEqual(delivered);
    expect((await send(saved.thread.id, saved.input.messageId)).dispatch.destination).toEqual(direct.dispatch.destination);
    expect(orca.sent).toHaveLength(3);
    const home = await fx.comment('New message after returning to Home');
    expect((await send(home.thread.id, home.input.messageId)).dispatch.destination).toEqual(destination);
    await vi.waitFor(() => expect(orca.sent).toHaveLength(4));
    expect(orca.sent.at(-1)?.slice(4, 8)).toEqual(['--to', 'bot:' + pd, '--chat', 'pd-home']);
    const commands = new Set(orca.commands.map(args => args.slice(0, 2).join(' ')));
    expect(commands).toContain('tab list');
    expect(commands).toEqual(new Set(['tab list', 'worktree ps', 'terminal list', 'bot chats', 'orchestration send']));
  } finally { await fx.close(); }
});

test('an external browser with a local bridge tracks Orca workspace focus across one tab session', async () => {
  const { fx, orca } = await setup();
  try {
    const external = await externalBrowser(fx);
    Object.assign(orca.state, { worktreeFocus: designer, pdTabActive: true, designerActive: false });
    const design = await fx.targets(external);
    expect(design).toMatchObject({ currentOrcaLabel: designer, selectionState: 'default' });
    const saved = await fx.comment('The tab flag belongs to PD while Designer has workspace focus');
    await jsonData(await fx.request('/api/comments/' + saved.thread.id + '/dispatch-agent', {
      ...saved.input, destination: design.selectedTarget,
    }, { ...external, [orcaCurrentDeliveryHeader]: '1' }), receipt);
    await vi.waitFor(() => expect(orca.sent).toHaveLength(1));
    expect(orca.sent[0]?.slice(4, 8)).toEqual(['--to', 'bot:' + designer, '--chat', 'designer-home']);
    orca.state.worktreeFocus = pd;
    expect(await fx.targets(external)).toMatchObject({ currentOrcaLabel: pd, selectionState: 'default' });
    orca.state.worktreeFocus = '';
    expect(await fx.targets(external)).toMatchObject({ selectionState: 'none', selectedTarget: null });
  } finally { await fx.close(); }
});

test('folder bot homes with two live chats and no focus contract require an explicit recipient', async () => {
  const { fx, orca, product } = await setup();
  try {
    orca.state.folderLayoutUnavailable = true;
    const home = await fx.targets(product);
    expect(home).toMatchObject({ currentOrcaLabel: pd, selectionState: 'default' });
    orca.state.pdReviewOpen = true;
    const ambiguous = await fx.targets(product);
    expect(ambiguous).toMatchObject({ selectionState: 'none', selectedTarget: null });
    const review = ambiguous.targets.find(target => target.targetRef === 'orca_session_id:pd-review');
    expect(review).toBeDefined();
    const note = await fx.comment('Explicit Review while active pane is unknown');
    const path = '/api/comments/' + note.thread.id + '/dispatch-agent';
    expect((await fx.request(path, { ...note.input, destination: home.selectedTarget },
      { ...product, [orcaCurrentDeliveryHeader]: '1' })).status).toBe(503);
    expect(orca.sent).toEqual([]);
    const destination = { providerId: review?.providerId, instanceId: review?.instanceId, targetRef: review?.targetRef };
    const pinned = await jsonData(await fx.request(fx.targetPath + '/select', { destination,
      expectedSelectionVersion: ambiguous.selectionVersion }, product), scopedAgentTargetsSchema);
    await jsonData(await fx.request(path, { ...note.input, destination }, product), receipt);
    await vi.waitFor(() => expect(orca.sent).toHaveLength(1));
    expect(orca.sent[0]?.slice(4, 8)).toEqual(['--to', 'bot:' + pd, '--chat', 'pd-review']);
    orca.state.pdReviewOpen = false;
    const latest = await jsonData(await fx.request(fx.targetPath + '/select', {
      destination: null, expectedSelectionVersion: pinned.selectionVersion,
    }, product), scopedAgentTargetsSchema);
    expect(latest.selectedTarget).toEqual(home.selectedTarget);
  } finally { await fx.close(); }
});

test('rejects delivery if a different already-open chat becomes active after the final inspection snapshot', async () => {
  const { fx, orca, product } = await setup();
  try {
    orca.state.pdActiveChat = 'pd-home';
    const { selectedTarget: destination } = await fx.targets(product);
    const note = await fx.comment('Keep both chat panes open while changing focus');
    let snapshots = 0;
    orca.hooks.afterTerminalSnapshot = () => { if (++snapshots === 3) orca.state.pdActiveChat = 'pd-review'; };
    const result = await jsonData(await fx.request('/api/comments/' + note.thread.id + '/dispatch-agent', {
      ...note.input, destination,
    }, { ...product, [orcaCurrentDeliveryHeader]: '1' }), receipt);
    await vi.waitFor(async () => {
      expect((await fx.statuses(note.thread.id)).find(item => item.dispatch.dispatchId === result.dispatch.dispatchId)?.dispatch.delivery)
        .toMatchObject({ status: 'failed', code: 'target_changed' });
    });
    expect(orca.sent).toEqual([]);
    expect(snapshots).toBeGreaterThanOrEqual(4);
  } finally { await fx.close(); }
});

test('rejects a copied URL marker that appears in another worktree during the final Current check', async () => {
  const { fx, orca, product } = await setup();
  try {
    const { selectedTarget: destination } = await fx.targets(product);
    expect(destination?.targetRef).toBe('orca_session_id:pd-home');
    let snapshots = 0;
    orca.hooks.afterTerminalSnapshot = () => {
      if (++snapshots === 4) reportMarker(orca, designer, product[orcaBrowserContextHeader]);
    };
    await expectCurrentChanged(fx, product, destination, 'The address was copied during the Current check');
    expect(orca.sent).toEqual([]);
    expect(await fx.targets(product)).toMatchObject({ selectionState: 'none', selectedTarget: null });
  } finally { await fx.close(); }
});

test('a copied Designer marker cannot replace the discovered PD page before either first dispatch lookup', async () => {
  const { fx, orca, product } = await setup();
  try {
    const discovery = await fx.request(fx.targetPath, undefined, product);
    const proof = product[orcaPageProofHeader];
    const { selectedTarget: destination } = await jsonData(discovery, scopedAgentTargetsSchema);
    expect(destination?.targetRef).toBe('orca_session_id:pd-home');
    const note = await fx.comment('Keep PD as the owner of this pending comment');
    const pooled = await fx.comment('Keep PD as the owner of this pending pool');
    reportMarker(orca, designer, product[orcaBrowserContextHeader]);
    orca.state.pdEditorMissing = true;
    const latest = { ...product, [orcaCurrentDeliveryHeader]: '1' };
    const comment = await fx.request('/api/comments/' + note.thread.id + '/dispatch-agent', { ...note.input, destination }, latest);
    const pool = await fx.request('/api/working-copies/' + fx.workingCopyId + '/canvas-tasks', {
      operationId: randomUUID(), expectedRevision: fx.contentRevision, canvasId: 'canvas-landing', destination,
      threads: [{ threadId: pooled.thread.id, expectedThreadVersion: pooled.thread.threadVersion }],
    }, { ...latest, [orcaPageProofHeader]: proof });
    expect([comment.status, pool.status]).toEqual([503, 503]);
    expect(orca.sent).toEqual([]);
    expect(await fx.targets(product)).toMatchObject({ selectionScope: null, selectedTarget: null });
  } finally { await fx.close(); }
});

test('a different session cannot enroll the published PD marker or reuse its proof', async () => {
  const { fx, orca, product } = await setup();
  try {
    const { selectedTarget: destination } = await fx.targets(product);
    expect(destination?.targetRef).toBe('orca_session_id:pd-home');
    const note = await fx.comment('Session B cannot follow the public PD marker');
    const sessionB = { ...product, [uiSessionHeader]: randomUUID() };
    const { [orcaPageProofHeader]: _, ...withoutProof } = sessionB;
    for (const headers of [withoutProof, sessionB, { ...withoutProof, [orcaBrowserContextHeader]: 'external',
      [orcaPageEnrollmentHeader]: `${product[orcaBrowserContextHeader]}.${randomUUID()}` }]) {
      const response = await fx.request(fx.targetPath, undefined, headers);
      expect(orcaPageProofSchema.safeParse(response.headers.get(orcaPageProofHeader)).success).toBe(false);
      expect(await jsonData(response, scopedAgentTargetsSchema)).toMatchObject({ selectedTarget: null, targets: [] });
      const sent = await fx.request('/api/comments/' + note.thread.id + '/dispatch-agent', { ...note.input, destination }, {
        ...headers, [orcaCurrentDeliveryHeader]: '1',
      });
      expect(sent.status).toBe(503);
      expect(orcaPageProofSchema.safeParse(sent.headers.get(orcaPageProofHeader)).success).toBe(false);
    }
    expect(orca.sent).toEqual([]);
  } finally { await fx.close(); }
});

test('proofs bind the principal and reject an incomplete owner tuple', () => {
  const owners = new OrcaPageOwners();
  const browser = { session: randomUUID(), origin: 'http://127.0.0.1:5444', userAgent: electron, hostEnabled: true, preferencePrincipal: 'local' };
  const page = { worktreeId: pd, browserPageId: randomUUID(), url: browser.origin, active: true, loaded: true };
  const marker = randomUUID();
  expect(owners.proof(browser, marker, page, true)).toBeUndefined();
  const editor = { ...page, generation: 1 };
  const proof = owners.proof(browser, marker, editor, true);
  expect(orcaPageProofSchema.safeParse(proof).success).toBe(true);
  expect(owners.proof({ ...browser, orcaPageProof: proof }, marker, editor, false)).toBe(proof);
  expect(owners.proof({ ...browser, preferencePrincipal: 'another', orcaPageProof: proof }, marker, editor, false)).toBeUndefined();
});

test('failed Orca enrollment leaves T3 targets and delivery available to an unknown Electron host', async () => {
  const orca = orcaBotHomesFixture();
  const fx = await agentFixture({ orcaCommand: orca.run });
  try {
    Object.assign(orca.state, { origin: fx.control(), copy: fx.workingCopyId });
    const headers = { 'User-Agent': electron, [orcaBrowserContextHeader]: 'external', [agentRuntimeStatusHeader]: '2',
      [orcaPageEnrollmentHeader]: `${randomUUID()}.${randomUUID()}` };
    const response = await fx.request(fx.targetPath, undefined, headers);
    expect(response.headers.get(orcaPageProofHeader)).toBeNull();
    const { targets } = await jsonData(response, scopedAgentTargetsSchema);
    const available = targets.find(target => target.providerId === 't3code' && target.selectable);
    expect(available).toBeDefined();
    expect(targets.some(target => target.providerId === 'orca')).toBe(false);
    const destination = await fx.choose(available!.targetRef.split(':').at(-1)!, headers);
    const note = await fx.comment('This Electron host can still send through T3');
    await jsonData(await fx.request('/api/comments/' + note.thread.id + '/dispatch-agent', { ...note.input, destination }, headers), receipt);
    await vi.waitFor(async () => expect(await fx.fake.sends()).toHaveLength(1));
  } finally { await fx.close(); }
});

test('the final tab read catches the sending page disappearing during the last terminal query', async () => {
  let scopedReads = 0;
  const { fx, orca, product } = await setup(run => async (args, signal, purpose) => {
    const last = args[0] === 'terminal' && args[1] === 'list' && args.includes('--worktree') && ++scopedReads === 2;
    if (last) {
      // Keep tab-list fast while the last terminal read is still in flight.
      await delay(30, undefined, { signal });
      orca.state.pdEditorMissing = true;
    }
    return run(args, signal, purpose);
  });
  try {
    const { selectedTarget: destination } = await fx.targets(product);
    expect(destination?.targetRef).toBe('orca_session_id:pd-home');
    await expectCurrentChanged(fx, product, destination, 'The bound PD page closed during the final terminal read');
    expect(scopedReads).toBe(2);
    expect(orca.sent).toEqual([]);
  } finally { await fx.close(); }
});

test('Designer Current survives a PD roster outage and closing PD, while duplicate IDs still fail closed', async () => {
  const { fx, orca, product, design } = await setup();
  try {
    expect((await fx.targets(product)).selectionState).toBe('default');
    orca.state.pdRosterFailed = true;
    const { selectedTarget: destination } = await fx.targets(design);
    expect(destination?.targetRef).toBe('orca_session_id:designer-home');
    const note = await fx.comment('Send from Designer while the PD tab is closing');
    let snapshots = 0;
    orca.hooks.afterTerminalSnapshot = () => { if (++snapshots === 3) orca.state.pdEditorMissing = true; };
    const result = await jsonData(await fx.request('/api/comments/' + note.thread.id + '/dispatch-agent', {
      ...note.input, destination,
    }, { ...design, [orcaCurrentDeliveryHeader]: '1' }), receipt);
    await vi.waitFor(async () => {
      expect((await fx.statuses(note.thread.id)).find(item => item.dispatch.dispatchId === result.dispatch.dispatchId)?.dispatch.delivery)
        .toMatchObject({ status: 'accepted' });
    });
    expect(orca.state.pdEditorMissing).toBe(true);
    expect(orca.sent[0]?.slice(4, 8)).toEqual(['--to', 'bot:' + designer, '--chat', 'designer-home']);
    orca.state.duplicateDesignerRecipient = true;
    expect(await fx.targets(design)).toMatchObject({ selectionState: 'none', selectedTarget: null });
  } finally { await fx.close(); }
});

test('an older Orca can only use global browser focus for legacy requests', async () => {
  const { fx, orca, product } = await setup();
  try {
    orca.documents.clear();
    expect(await fx.targets(product)).toMatchObject({ selectionState: 'none', selectedTarget: null });
    expect(await fx.targets(legacyClient())).toMatchObject({ selectedTarget: { targetRef: 'orca_session_id:designer-home' } });
  } finally { await fx.close(); }
});

test('pin ownership follows a verified Orca page across reload and rejects copied tab session IDs', async () => {
  const { fx, orca, product, design } = await setup();
  try {
    const before = await fx.targets(product);
    const destination = (await fx.targets(design)).selectedTarget;
    const pinned = await jsonData(await fx.request(fx.targetPath + '/select', {
      destination, expectedSelectionVersion: before.selectionVersion,
    }, product), scopedAgentTargetsSchema);
    const copied = { ...design, [uiSessionHeader]: product[uiSessionHeader] };
    expect(await fx.targets(copied)).toMatchObject({ selectionState: 'none', selectionScope: null });
    const originalPage = orca.documents.get(pd)?.page;
    const reloadedMarker = randomUUID();
    const reload = await enrollPage(fx, orca, pd, reloadedMarker, originalPage);
    expect(await fx.targets(reload)).toMatchObject({
      selectionState: 'selected', selectedTarget: destination, selectionVersion: pinned.selectionVersion,
    });
    const reloadedPage = orca.documents.get(pd)!;
    reloadedPage.generation = 2;
    expect(await fx.targets(reload)).toMatchObject({ selectionState: 'none', selectionScope: null });
    reportMarker(orca, pd, reloadedMarker);
    expect(await fx.targets(reload)).toMatchObject({ selectionState: 'none', selectionScope: null });
    const nextMarker = randomUUID();
    const fresh = await enrollPage(fx, orca, pd, nextMarker);
    expect(await fx.targets(fresh)).toMatchObject({
      selectionState: 'default', selectionVersion: 0,
    });
  } finally { await fx.close(); }
});

test('verified pages in one bot can use the same copy, another copy, or coexist with Home and another bot', async () => {
  const { fx, orca, product, design } = await setup();
  try {
    const other = await fx.execute('design_create_project', {
      operationId: randomUUID(), name: 'Another design', template: 'empty',
    });
    const marker = randomUUID();
    const documentId = 'second-designer';
    const secondPage = { bot: designer, documentId, search: '?' + new URLSearchParams({
      workingCopyId: fx.workingCopyId, canvasId: 'canvas-other',
    }) };
    orca.extraEditors.push(secondPage);
    const second = await enrollPage(fx, orca, documentId, marker);
    const assertCurrent = async (headers: typeof design, bot: string, copy = fx.workingCopyId) => {
      const path = '/api/working-copies/' + copy + '/agent-targets';
      const data = await jsonData(await fx.request(path, undefined, headers), scopedAgentTargetsSchema);
      expect(data).toMatchObject({ currentOrcaLabel: bot, selectionState: 'default' });
      return data;
    };
    await Promise.all([assertCurrent(product, pd), assertCurrent(design, designer), assertCurrent(second, designer)]);
    secondPage.search = '?' + new URLSearchParams({ workingCopyId: other.workingCopyId });
    const [, original] = await Promise.all([
      assertCurrent(product, pd), assertCurrent(design, designer), assertCurrent(second, designer, other.workingCopyId),
    ]);
    const { [orcaBrowserContextHeader]: _, ...legacy } = design;
    expect((await fx.targets(legacy)).selectedTarget?.targetRef).not.toBe('orca_session_id:designer-home');

    const note = await fx.comment('Send from the original copy while a second editor navigates within the bot');
    let snapshots = 0;
    orca.hooks.afterTerminalSnapshot = () => { if (++snapshots === 3) secondPage.search = ''; };
    const result = await jsonData(await fx.request('/api/comments/' + note.thread.id + '/dispatch-agent', {
      ...note.input, destination: original.selectedTarget,
    }, { ...design, [orcaCurrentDeliveryHeader]: '1' }), receipt);
    await vi.waitFor(async () => {
      expect((await fx.statuses(note.thread.id)).find(item => item.dispatch.dispatchId === result.dispatch.dispatchId)?.dispatch.delivery)
        .toMatchObject({ status: 'accepted' });
    });
    expect(orca.sent[0]?.slice(4, 8)).toEqual(['--to', 'bot:' + designer, '--chat', 'designer-home']);
    expect(secondPage.search).toBe('');
    await Promise.all([assertCurrent(product, pd), assertCurrent(design, designer)]);
  } finally { await fx.close(); }
});


test('a URL marker must identify one loaded page with a valid ID on the requested copy', () => {
  const origin = 'http://127.0.0.1:4000';
  const marker = randomUUID();
  const url = origin + '/?workingCopyId=work&' + orcaTabMarkerParam + '=' + marker;
  const tab = { worktreeId: 'studio', active: true, loaded: true, url };
  const page = { ...tab, browserPageId: randomUUID(), generation: 1 };
  const find = (...tabs: Parameters<typeof currentOrcaEditors>[0]) => currentOrcaEditors(tabs, origin, 'work', [], true, marker);
  expect(find(page)).toEqual([page]);
  const challenge = randomUUID();
  const enrollment = { ...page, url: origin + '/?workingCopyId=work', title: 'Helpra Design' + orcaTabTitleSuffix(challenge) };
  const enroll = (...tabs: Parameters<typeof currentOrcaEditors>[0]) => markedOrcaEditor(tabs, origin, 'work', marker, challenge);
  expect(enroll(enrollment)).toEqual(enrollment);
  expect(enroll(page)).toBeUndefined();
  expect(enroll({ ...enrollment, generation: undefined })).toBeUndefined();
  expect(find({ ...page, generation: undefined })).toBeUndefined();
  expect(enroll(enrollment, { ...page, browserPageId: randomUUID() })).toBeUndefined();
  expect(find(tab)).toBeUndefined();
  expect(find({ ...page, browserPageId: 'invalid' })).toBeUndefined();
  expect(find({ ...page, loaded: false })).toBeUndefined();
  expect(find({ ...page, url: url + '&' + orcaTabMarkerParam + '=' + marker })).toBeUndefined();
  expect(find({ ...page, url: url.replace('workingCopyId=work', 'workingCopyId=other') })).toBeUndefined();
  expect(find(page, { ...page, loaded: false, browserPageId: randomUUID(), url: url.replace('workingCopyId=work', 'workingCopyId=other') })).toBeUndefined();
  expect(find(page, { ...page, url: origin + '/another-route' })).toBeUndefined();
});

test.each(['active Review', 'without layout'])('a missing roster entry blocks Current with %s', async mode => {
  const { fx, orca, product } = await setup();
  try {
    const { selectedTarget: destination } = await fx.targets(product);
    Object.assign(orca.state, { pdActiveChat: 'pd-review', pdReviewMissingFromRoster: true, folderLayoutUnavailable: mode === 'without layout' });
    expect(await fx.targets(product)).toMatchObject({ selectionState: 'none', selectedTarget: null });
    const note = await fx.comment('Review disappeared from the roster but its pane is still open');
    const response = await fx.request('/api/comments/' + note.thread.id + '/dispatch-agent',
      { ...note.input, destination }, { ...product, [orcaCurrentDeliveryHeader]: '1' });
    expect(response.status).toBe(503);
    expect(orca.sent).toEqual([]);
  } finally { await fx.close(); }
});

test('an external browser rejects delivery when focus changes inside the last terminal snapshot', async () => {
  const { fx, orca } = await setup();
  try {
    const external = await externalBrowser(fx);
    Object.assign(orca.state, { worktreeFocus: designer, pdTabActive: true, designerActive: false, folderLayoutUnavailable: true });
    const { selectedTarget: destination } = await fx.targets(external);
    expect(destination?.targetRef).toBe('orca_session_id:designer-home');
    const note = await fx.comment('Focus switches while the final terminal query is running');
    let snapshots = 0;
    orca.hooks.afterTerminalSnapshot = () => { if (++snapshots === 4) orca.state.worktreeFocus = pd; };
    const result = await jsonData(await fx.request('/api/comments/' + note.thread.id + '/dispatch-agent', {
      ...note.input, destination,
    }, { ...external, [orcaCurrentDeliveryHeader]: '1' }), receipt);
    await vi.waitFor(async () => {
      expect((await fx.statuses(note.thread.id)).find(item => item.dispatch.dispatchId === result.dispatch.dispatchId)?.dispatch.delivery)
        .toMatchObject({ status: 'failed', code: 'target_changed' });
    });
    expect(snapshots).toBe(5);
    expect(orca.sent).toEqual([]);
  } finally { await fx.close(); }
});

test('a dropped page snapshot never reads or changes a legacy pin with the same version', async () => {
  const { fx, orca, product: initial, design } = await setup();
  try {
    const legacy = legacyClient();
    const pdHome = (await fx.targets(initial)).selectedTarget;
    const designerHome = (await fx.targets(design)).selectedTarget;
    const pin = (headers: Record<string, string>, destination: typeof pdHome, expectedSelectionScope?: string) =>
      fx.request(fx.targetPath + '/select', { destination, expectedSelectionVersion: 0, expectedSelectionScope }, headers);
    const old = await jsonData(await pin(legacy, pdHome), scopedAgentTargetsSchema);
    const product = await enrollPage(fx, orca, pd, undefined, orca.documents.get(pd)?.page, legacy[uiSessionHeader]);
    const page = await jsonData(await pin(product, designerHome, (await fx.targets(product)).selectionScope ?? undefined), scopedAgentTargetsSchema);
    expect(old).toMatchObject({ selectionVersion: 1, selectedTarget: pdHome });
    expect(page).toMatchObject({ selectionVersion: 1, selectedTarget: designerHome });
    let calls = 0;
    const failOnce = () => { if (++calls === 1) throw new Error('Temporary tab list failure'); };
    orca.hooks.beforeTabList = failOnce;
    expect(await fx.targets(product)).toMatchObject({ selectionState: 'none', selectedTarget: null, selectionScope: null });
    expect(calls).toBe(1);
    expect(await fx.targets(product)).toEqual(page);

    calls = 0;
    const update = await fx.request(fx.targetPath + '/select',
      { destination: pdHome, expectedSelectionVersion: 1, expectedSelectionScope: page.selectionScope }, product);
    expect(update.status).toBe(503);
    expect(calls).toBe(1);
    const note = await fx.comment('Do not send to the old session pin when verification fails');
    const send = (destination: typeof pdHome) => fx.request('/api/comments/' + note.thread.id + '/dispatch-agent', { ...note.input, destination }, product);
    calls = 0;
    const unavailable = await jsonData(await send(pdHome), receipt);
    expect(calls).toBe(1);
    await vi.waitFor(async () => {
      expect((await fx.statuses(note.thread.id)).find(item => item.dispatch.dispatchId === unavailable.dispatch.dispatchId)?.dispatch.delivery)
        .toMatchObject({ status: 'failed' });
    });
    expect(orca.sent).toEqual([]);
    expect(await fx.targets(legacy)).toMatchObject(noOrca);
    expect(await fx.targets(product)).toEqual(page);
    const another = await fx.comment('Send to the verified page pin after reconnecting');
    await jsonData(await fx.request('/api/comments/' + another.thread.id + '/dispatch-agent',
      { ...another.input, destination: designerHome }, product), receipt);
    await vi.waitFor(() => expect(orca.sent.map(args => args.slice(4, 8))).toEqual([
      ['--to', 'bot:' + designer, '--chat', 'designer-home'],
    ]));
  } finally { await fx.close(); }
});

test('the old CLI counts a loading editor and only absent headers permit global focus', async () => {
  const { fx, orca, product } = await setup();
  try {
    orca.documents.clear();
    orca.state.editorLoaded = false;
    expect(await fx.targets(product)).toMatchObject({ selectionState: 'none', selectedTarget: null });
    const malformed = await fx.request(fx.targetPath, undefined, { ...product, [orcaBrowserContextHeader]: 'wrong-context' });
    expect(malformed.status).toBe(400);
    expect(await fx.targets(legacyClient())).toMatchObject({ selectionState: 'default', selectedTarget: { targetRef: 'orca_session_id:designer-home' } });
  } finally { await fx.close(); }
});

test('a legacy session can upgrade but cannot downgrade after its modern proof is rejected', async () => {
  const { fx, orca } = await setup();
  try {
    orca.documents.clear();
    Object.assign(orca.state, { pdEditorMissing: true, projectEditorMissing: true });
    const pending = await enrollLegacyDesigner(fx, orca);
    const { selectedTarget: destination } = await fx.targets(pending);
    expect(destination?.targetRef).toBe('orca_session_id:designer-home');
    orca.bindPage(designer, url => url);
    const capability = await fx.request(fx.targetPath, undefined, pending);
    expect(capability.headers.get(orcaPageEnrollmentHeader)).toBe(orcaModernEnrollment);
    expect(await jsonData(capability, scopedAgentTargetsSchema)).toMatchObject(noOrca);
    const modern = await enrollPage(fx, orca, designer, undefined, undefined, pending[uiSessionHeader]);
    expect(await fx.targets(modern)).toMatchObject({ selectedTarget: destination });

    orca.documents.clear();
    const rejected = await fx.request(fx.targetPath, undefined, modern);
    expect(rejected.headers.get(orcaPageProofHeader)).toBe('rejected');
    const challenge = randomUUID();
    orca.hooks.legacyTabTitle = () => orcaTabTitleSuffix(challenge);
    await fx.restart();
    orca.state.origin = fx.control();
    const downgraded = await fx.request(fx.targetPath, undefined, { ...pending, [orcaPageEnrollmentHeader]: titleAttempt(challenge) });
    expect(downgraded.headers.get(orcaPageEnrollmentHeader)).toBeNull();
    expect(await jsonData(downgraded, scopedAgentTargetsSchema)).toMatchObject(noOrca);
    expect(await fx.targets(pending)).toMatchObject(noOrca);
    expect(await fx.targets({ ...legacyClient(), [uiSessionHeader]: pending[uiSessionHeader] })).toMatchObject(noOrca);
    expect((await fx.request('/api/agent-targets/select', { ideId: 'orca' }, pending, false)).ok).toBe(false);

    const note = await fx.comment('A rejected modern session must not deliver through legacy Current');
    expect((await fx.request('/api/comments/' + note.thread.id + '/dispatch-agent', { ...note.input, destination },
      { ...pending, [orcaCurrentDeliveryHeader]: '1' })).status).toBe(503);
    expect(orca.sent).toEqual([]);
  } finally { await fx.close(); }
});

test('rejecting a first modern proof bars legacy enrollment for the same browser session', async () => {
  const { fx, orca } = await setup();
  try {
    orca.documents.clear();
    Object.assign(orca.state, { pdEditorMissing: true, projectEditorMissing: true });
    const pending = legacyProbe();
    const rejected = await fx.request(fx.targetPath, undefined, { ...pending,
      [orcaBrowserContextHeader]: randomUUID(), [orcaPageProofHeader]: '0'.repeat(64) });
    expect(rejected.headers.get(orcaPageProofHeader)).toBe('rejected');
    const challenge = randomUUID();
    orca.hooks.legacyTabTitle = () => orcaTabTitleSuffix(challenge);
    const attempted = await fx.request(fx.targetPath, undefined, { ...pending, [orcaPageEnrollmentHeader]: titleAttempt(challenge) });
    expect(attempted.headers.get(orcaPageEnrollmentHeader)).toBeNull();
    expect(await jsonData(attempted, scopedAgentTargetsSchema)).toMatchObject(noOrca);
  } finally { await fx.close(); }
});

test('an open chat missing from the active roster blocks Current in a linked workspace', async () => {
  const { fx, orca } = await setup();
  try {
    Object.assign(orca.state, { designerLinked: true, folderLayoutUnavailable: true });
    const design = await enrollPage(fx, orca, designer);
    const { selectedTarget: destination } = await fx.targets(design);
    expect(destination?.targetRef).toBe('orca_session_id:designer-home');
    Object.assign(orca.state, { designerHomeOnly: false, designerReviewMissingFromActiveRoster: true });
    const listed = await fx.targets(design);
    expect(listed).toMatchObject({ selectionState: 'none', selectedTarget: null,
      providers: expect.arrayContaining([expect.objectContaining({ providerId: 'orca', state: 'discovery_failed' })]) });
    expect(listed.targets).toContainEqual(expect.objectContaining({ targetRef: destination?.targetRef, selectable: true }));
    const note = await fx.comment('The linked workspace still has an open Review pane');
    const response = await fx.request('/api/comments/' + note.thread.id + '/dispatch-agent',
      { ...note.input, destination }, { ...design, [orcaCurrentDeliveryHeader]: '1' });
    expect(response.status).toBe(503);
    expect(orca.sent).toEqual([]);
  } finally { await fx.close(); }
});

const browserModes = ['embedded', 'external'] as const;
const navigationCases = browserModes.flatMap(mode => ['legacy', 'modern'].map(cli => ({ mode, cli })));

test.each(navigationCases)('rejects Current when a $cli tab changes copy during a terminal read ($mode)', async ({ mode, cli }) => {
  const { fx, orca, design } = await setup();
  try {
    if (cli === 'legacy') orca.documents.clear();
    Object.assign(orca.state, { folderLayoutUnavailable: true, worktreeFocus: designer, pdEditorMissing: true, projectEditorMissing: true });
    const headers = mode === 'embedded' ? cli === 'legacy' ? await enrollLegacyDesigner(fx, orca) : design : await externalBrowser(fx);
    const { selectedTarget: destination } = await fx.targets(headers);
    expect(destination?.targetRef).toBe('orca_session_id:designer-home');
    let snapshots = 0;
    orca.hooks.afterTerminalSnapshot = () => {
      if (++snapshots === 5) Object.assign(orca.state, { designerMoved: true, designerScoped: false });
    };
    await expectCurrentChanged(fx, headers, destination, 'The tab navigates during the terminal query');
    expect(orca.state.designerMoved).toBe(true);
    expect(snapshots).toBe(5);
    expect(orca.sent).toEqual([]);
  } finally { await fx.close(); }
});

test.each(browserModes)('rejects Current when Home switches to Review during the tab read (%s)', async mode => {
  const { fx, orca, product } = await setup();
  try {
    const headers = mode === 'embedded' ? product : await externalBrowser(fx);
    Object.assign(orca.state, { pdActiveChat: 'pd-home', worktreeFocus: pd });
    const { selectedTarget: destination } = await fx.targets(headers);
    expect(destination?.targetRef).toBe('orca_session_id:pd-home');
    let terminalsRead = 0;
    orca.hooks.afterTerminalSnapshot = () => { terminalsRead++; };
    orca.hooks.beforeTabList = () => {
      // The chat changes inside the last tab read, after both earlier terminal snapshots.
      if (terminalsRead === 5) queueMicrotask(() => { orca.state.pdActiveChat = 'pd-review'; });
    };
    await expectCurrentChanged(fx, headers, destination, 'Review becomes active during the tab query');
    expect(orca.state.pdActiveChat).toBe('pd-review');
    expect(terminalsRead).toBe(6);
    expect(orca.sent).toEqual([]);
  } finally { await fx.close(); }
});

test('external Current rejects a second editor opened during a terminal read without desktop focus', async () => {
  const { fx, orca } = await setup();
  try {
    const headers = await externalBrowser(fx);
    Object.assign(orca.state, { worktreeFocus: '', pdEditorMissing: true, projectEditorMissing: true });
    const { selectedTarget: destination } = await fx.targets(headers);
    expect(destination?.targetRef).toBe('orca_session_id:designer-home');
    let snapshots = 0;
    orca.hooks.afterTerminalSnapshot = () => { if (++snapshots === 5) orca.state.pdEditorMissing = false; };
    await expectCurrentChanged(fx, headers, destination, 'A second editor appears while the terminal query is running');
    expect(orca.state.pdEditorMissing).toBe(false);
    expect(snapshots).toBe(5);
    expect(orca.sent).toEqual([]);
  } finally { await fx.close(); }
});

test.each([
  { mode: 'embedded', latency: 2000, waves: 2, outcome: { status: 'accepted' } },
  { mode: 'external', latency: 2000, waves: 2, outcome: { status: 'accepted' } },
  { mode: 'embedded', latency: 10_000, waves: 1, outcome: { status: 'failed', code: 'agent_unavailable', retryable: true } },
] as const)('handles $latency ms final CLI queries in $mode', async ({ mode, latency, waves, outcome }) => {
  let snapshots = 0;
  const finalReads: string[] = [];
  const { fx, orca, design } = await setup(run => async (args, signal, purpose) => {
    const [command] = args;
    if (snapshots >= 3 && command && ['tab', 'worktree', 'terminal'].includes(command)) {
      finalReads.push(args.slice(0, 2).join(' '));
      await delay(latency, undefined, { signal });
    }
    return run(args, signal, purpose);
  });
  try {
    const headers = mode === 'embedded' ? design : await externalBrowser(fx);
    Object.assign(orca.state, { worktreeFocus: designer, folderLayoutUnavailable: true });
    const { selectedTarget: destination } = await fx.targets(headers);
    expect(destination?.targetRef).toBe('orca_session_id:designer-home');
    orca.hooks.afterTerminalSnapshot = () => { snapshots++; };
    expect(await settleCurrent(fx, headers, destination, 'Send after a slow Orca topology check', outcome)).toMatchObject(outcome);
    const commands = ['worktree ps', 'terminal list', 'tab list'];
    expect(finalReads).toEqual([...Array.from({ length: waves }, () => commands).flat(),
      ...(waves === 2 ? ['worktree ps', 'terminal list'] : [])]);
    expect(orca.sent.map(args => args.slice(4, 8))).toEqual(outcome.status === 'accepted'
      ? [['--to', 'bot:' + designer, '--chat', 'designer-home']] : []);
  } finally { await fx.close(); }
});

test('Current reports unavailability when the read-only tab list times out during the final inspection', async () => {
  let terminalReads = 0;
  const { fx, orca, design } = await setup(run => async (args, signal, purpose) => {
    if (terminalReads === 2 && args[0] === 'tab' && args[1] === 'list') throw new Error('Orca CLI timed out');
    return run(args, signal, purpose);
  });
  try {
    const { selectedTarget: destination } = await fx.targets(design);
    expect(destination?.targetRef).toBe('orca_session_id:designer-home');
    orca.hooks.afterTerminalSnapshot = () => { terminalReads++; };
    await settleCurrent(fx, design, destination, 'The tab list times out during Current verification',
      { status: 'failed', code: 'agent_unavailable', retryable: true });
    expect(orca.sent).toEqual([]);
  } finally { await fx.close(); }
});

async function expectCurrentChanged(fx: Awaited<ReturnType<typeof agentFixture>>, headers: Record<string, string>,
  destination: z.infer<typeof scopedAgentTargetsSchema>['selectedTarget'], message: string) {
  await settleCurrent(fx, headers, destination, message, { status: 'failed', code: 'target_changed' });
}

async function settleCurrent(fx: Awaited<ReturnType<typeof agentFixture>>, headers: Record<string, string>,
  destination: z.infer<typeof scopedAgentTargetsSchema>['selectedTarget'], message: string, expected: object) {
  const note = await fx.comment(message);
  const { dispatch } = await jsonData(await fx.request('/api/comments/' + note.thread.id + '/dispatch-agent', {
    ...note.input, destination,
  }, { ...headers, [orcaCurrentDeliveryHeader]: '1' }), receipt);
  return vi.waitFor(async () => {
    const delivery = (await fx.statuses(note.thread.id)).find(item => item.dispatch.dispatchId === dispatch.dispatchId)?.dispatch.delivery;
    expect(delivery).toMatchObject({ phase: 'settled', ...expected });
    return delivery;
  }, { timeout: 18_000 });
}

test('external Current requires focus when another matching legacy editor is still loading', async () => {
  const { fx, orca } = await setup();
  try {
    const headers = await externalBrowser(fx);
    orca.documents.clear();
    Object.assign(orca.state, { worktreeFocus: designer, editorLoaded: false });
    const { selectedTarget: destination } = await fx.targets(headers);
    expect(destination?.targetRef).toBe('orca_session_id:designer-home');
    orca.state.worktreeFocus = '';
    expect(await fx.targets(headers)).toMatchObject({ selectionState: 'none', selectedTarget: null });
    const note = await fx.comment('A matching legacy page is loading and desktop focus is unavailable');
    const response = await fx.request('/api/comments/' + note.thread.id + '/dispatch-agent',
      { ...note.input, destination }, { ...headers, [orcaCurrentDeliveryHeader]: '1' });
    expect(response.status).toBe(503);
    expect(orca.sent).toEqual([]);
  } finally { await fx.close(); }
});
