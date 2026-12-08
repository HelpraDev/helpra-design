import { randomUUID } from 'node:crypto';
import { scopedAgentTargetsSchema } from '../../src/contracts/agent-delivery.js';
import { sessionIdeHeader } from '../../src/contracts/agent-providers.js';
import { result } from '../fixtures/external-account.js';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { boundedBridgeRoster } from '../../src/service/external/bridge/local-roster.js';
import { heartbeatInput, type Advertisement, type BridgeProject } from '../../src/service/external/bridge/protocol.js';
import { scopedTargets } from '../../src/service/external/bridge/targets.js';
import { discoverExternalOrca, type OrcaCommand } from '../../src/service/agent/orca.js';
import { bridgePresence, bridgeComment, copyAgentPath, bridgeTarget, dispatchComment, receipts, selectTarget } from '../fixtures/external-bridge.js';
import { bridgeCli, bridgeCliEnv, orcaCliFixture } from '../fixtures/external-bridge-cli.js';
import { spawnCredentialCli } from '../fixtures/external-cli.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { decideConsent, issuePat, prepareConsent } from '../fixtures/external-oauth.js';
import { alpha, beta, t3Fixture } from '../fixtures/t3code.js';

it('routes through installed CLI commands on the two personal hosts and reconciles a lost HTTP result without a second send', async () => {
  const fx = await externalEditorFixture({ tls: true });
  const workers: Array<ReturnType<typeof bridgeCli>> = [];
  try {
    const alice = await fx.session('designer'), bob = await fx.session('client');
    const a = await issuePat(fx, alice, 'Alice PAT', ['read', 'review']);
    const b = await issuePat(fx, bob, 'Bob PAT', ['read', 'review']);
    const dirA = path.join(fx.directory, 'alice-host');
    const dirB = path.join(fx.directory, 'bob-host');
    const root = path.join(dirA, 'local user worktree');
    await mkdir(root, { recursive: true });
    const [orcaA, orcaB, t3] = await Promise.all([
      orcaCliFixture(path.join(dirA, 'orca'), fx.controlOrigin),
      orcaCliFixture(path.join(dirB, 'orca'), fx.controlOrigin),
      t3Fixture(dirA),
    ]);
    await Promise.all([orcaA.configure({ workingCopyId: fx.a.workingCopyId }), orcaB.configure({ workingCopyId: fx.a.workingCopyId }), t3.configure({ omit: [beta] })]);
    const envA = bridgeCliEnv(fx, dirA, { ...t3.env, ...orcaA.env });
    const envB = bridgeCliEnv(fx, dirB, { ...orcaB.env, DESIGN_T3_ENABLED: '0', TEST_BRIDGE_PAT: b.secret });
    const login = await spawnCredentialCli(['login', fx.controlOrigin, '--pat-env', 'TEST_BRIDGE_PAT'], { ...envA, TEST_BRIDGE_PAT: a.secret }).exited;
    expect(login.code, login.stderr).toBe(0);
    const bind = await bridgeCli(fx, envA, ['--working-copy', fx.a.workingCopyId, '--root', root], ['bind']).exited;
    expect(bind.code, bind.stderr).toBe(0);
    const lost = path.join(dirA, 'lost-ack');
    const aWorker = bridgeCli(fx, { ...envA,
      NODE_OPTIONS: envA.NODE_OPTIONS + ' --import=' + new URL('../fixtures/external-bridge-drop.mjs', import.meta.url).href,
      HELPRA_TEST_LOST_BRIDGE_RESULT: lost,
    }, ['--device-name', 'Alice computer']);
    const bWorker = bridgeCli(fx, envB, ['--device-name', 'Bob computer', '--pat-env', 'TEST_BRIDGE_PAT']);
    workers.push(aWorker, bWorker);
    await vi.waitFor(async () => {
      expect((await bridgePresence(fx, alice.headers)).targets.map(row => row.providerId).sort()).toEqual(['orca', 't3code']);
      expect((await bridgePresence(fx, bob.headers)).targets.map(row => row.providerId)).toEqual(['orca']);
    }, { timeout: 12_000 });
    const aOrca = await selectTarget(fx, alice.headers, 'orca');
    const bOrca = await selectTarget(fx, bob.headers, 'orca');
    const aNote = await bridgeComment(fx, alice.headers, 'Alice Orca comment');
    const bNote = await bridgeComment(fx, bob.headers, 'Bob Orca comment');
    await Promise.all([dispatchComment(fx, alice.headers, aNote, aOrca), dispatchComment(fx, bob.headers, bNote, bOrca)]);
    await vi.waitFor(async () => {
      expect(await receipts(fx, alice.headers, aNote.workingCopyId, aNote.threadId)).toMatchObject([{ dispatch: { attempt: 1, delivery: { status: 'accepted' } } }]);
      expect(await receipts(fx, bob.headers, bNote.workingCopyId, bNote.threadId)).toMatchObject([{ dispatch: { attempt: 1, delivery: { status: 'accepted' } } }]);
    }, { timeout: 14_000 });
    expect(await readFile(lost, 'utf8')).toBe('dropped');
    expect((await orcaA.sends()).map(value => value.body.includes('Alice Orca comment'))).toEqual([true]);
    expect((await orcaB.sends()).map(value => value.body.includes('Bob Orca comment'))).toEqual([true]);
    const aT3 = await selectTarget(fx, alice.headers, 't3code');
    const t3Note = await bridgeComment(fx, alice.headers, 'Alice T3 comment');
    await dispatchComment(fx, alice.headers, t3Note, aT3);
    await vi.waitFor(async () => expect(await receipts(fx, alice.headers, t3Note.workingCopyId, t3Note.threadId))
      .toMatchObject([{ dispatch: { delivery: { status: 'accepted', externalRunId: 't3-run-fixture' } } }]), { timeout: 12_000 });
    expect(await t3.sends()).toMatchObject([{ id: alpha, body: expect.stringContaining('Alice T3 comment') }]);
    expect((await t3.commands()).filter(row => row.action === 'show').every(row => row.cwd === root)).toBe(true);

    const changed = await bridgeComment(fx, alice.headers, 'Must not reach a recreated thread');
    const recreated = { createdAt: '2026-10-03T00:00:00.000Z', title: 'New T3 thread under old ID' };
    await t3.configure({ omit: [beta], listOverrides: { [alpha]: recreated }, showOverrides: { [alpha]: recreated } });
    await dispatchComment(fx, alice.headers, changed, aT3);
    await vi.waitFor(async () => expect(await receipts(fx, alice.headers, changed.workingCopyId, changed.threadId))
      .toMatchObject([{ dispatch: { delivery: { status: 'failed', code: 'target_changed' } } }]), { timeout: 12_000 });
    expect(await t3.sends()).toHaveLength(1);
    expect(await orcaA.sends()).toHaveLength(1);
    expect(JSON.stringify(await bridgePresence(fx, alice.headers))).not.toContain(root);

    await bWorker.close();
    const missing = bridgeCli(fx, { ...envB, ORCA_CLI_COMMAND: path.join(dirB, 'does not exist') },
      ['--device-name', 'Bob computer', '--pat-env', 'TEST_BRIDGE_PAT']);
    workers.push(missing);
    await vi.waitFor(async () => expect(await bridgePresence(fx, bob.headers)).toMatchObject({
      connected: true, reason: 'no-ide', targets: [],
    }), { timeout: 12_000 });
    expect((await bridgePresence(fx, alice.headers)).connected).toBe(true);
  } finally {
    await Promise.all(workers.map(worker => worker.close()));
    await fx.close();
  }
}, 80_000);

it('opens a personal bridge using a saved device login, then withdraws its target on logout', async () => {
  const fx = await externalEditorFixture({ tls: true });
  const directory = path.join(fx.directory, 'device-workstation');
  const orca = await orcaCliFixture(directory, fx.controlOrigin);
  await orca.configure({ workingCopyId: fx.a.workingCopyId });
  const env = bridgeCliEnv(fx, directory, { ...orca.env, DESIGN_T3_ENABLED: '0' });
  const login = spawnCredentialCli(['login', fx.controlOrigin, '--device', '--device-name', 'Device workstation'], env);
  let worker: ReturnType<typeof bridgeCli> | undefined;
  try {
    const owner = await fx.session('designer');
    await vi.waitFor(() => expect(login.stderr()).toMatch(/enter [A-Z2-9]{4}-[A-Z2-9]{4}\./u), { timeout: 10_000 });
    const userCode = /enter ([A-Z2-9]{4}-[A-Z2-9]{4})\./u.exec(login.stderr())?.[1];
    if (!userCode) throw new Error('Missing device code.');
    await decideConsent(fx, owner, await prepareConsent(fx, owner, { kind: 'device', userCode }));
    const signedIn = await login.exited;
    expect(signedIn.code, signedIn.stderr).toBe(0);
    worker = bridgeCli(fx, env, ['--device-name', 'Device workstation']);
    await vi.waitFor(async () => expect(await bridgePresence(fx, owner.headers)).toMatchObject({
      reason: 'ready', devices: [{ deviceLabel: 'Device workstation', providers: ['orca'] }],
    }), { timeout: 12_000 });
    const logout = await spawnCredentialCli(['logout', fx.controlOrigin], env).exited;
    expect(logout.code, logout.stderr).toBe(0);
    await vi.waitFor(async () => expect(await bridgePresence(fx, owner.headers)).toMatchObject({
      connected: false, targets: [],
    }), { timeout: 10_000 });
  } finally {
    if (login.child.exitCode === null) login.child.kill();
    await worker?.close();
    await fx.close();
  }
}, 40_000);

it('discovers only canonical, explicitly scoped external editor tabs', async () => {
  const origin = 'https://design.fixture.test';
  const worktree = (worktreeId: string) => ({ worktreeId, isActive: true, agents: [{
    address: 'orca_session_id:' + worktreeId, paneKey: 'chat:leaf',
  }] });
  function orca(urls: string[], extra = false): OrcaCommand {
    const rows = urls.map((url, index) => ({ worktreeId: 'fixture-' + index, url, loaded: true, active: true }));
    return async ([family, action, id]) => {
      if (family === 'worktree') return { worktrees: rows.map(row => {
        const current = worktree(row.worktreeId);
        if (extra) current.agents.push({ address: 'orca_session_id:Extra', paneKey: 'background:leaf' });
        return current;
      }) };
      if (family === 'tab') return action === 'current' ? { tab: rows[0] } : { tabs: rows };
      if (family === 'terminal') return { terminals: [], visualLayouts: [{ worktreeId: rows[0]?.worktreeId,
        root: { activeTabId: 'chat', tabs: [{ tabId: 'chat', activeLeafId: 'leaf' }] } }] };
      if (family === 'agent') return { places: [id === 'orca_session_id:Extra'
        ? { worktreeId: rows[0]?.worktreeId, kind: 'chat', paneKey: 'background:leaf', state: 'working' }
        : { worktreeId: id?.split(':')[1], kind: 'chat', paneKey: 'chat:leaf', state: 'ready' }] };
      return {};
    };
  }
  expect(await discoverExternalOrca(orca([origin + '/login']), origin)).toMatchObject({ rows: [], complete: true });
  expect(await discoverExternalOrca(orca(['https://design.fixture.test.other.test/']), origin)).toMatchObject({ rows: [], complete: true });
  expect((await discoverExternalOrca(orca([origin + '/', origin + '/?workingCopyId=one']), origin)).rows).toHaveLength(1);
  expect((await discoverExternalOrca(orca([origin + '/?workingCopyId=one'], true), origin)).rows).toMatchObject([
    { workingCopyId: 'one', state: 'ready', active: { currentAgent: { targetRef: 'orca_session_id:fixture-0' } } },
    { workingCopyId: 'one', state: 'busy', active: { currentAgent: { targetRef: 'orca_session_id:Extra' } } },
  ]);
});


it('keeps a verified personal bridge chat selectable and deliverable during an incomplete scan', async () => {
  const fx = await externalEditorFixture({ tls: true });
  const directory = path.join(fx.directory, 'partial-scan-workstation');
  const orca = await orcaCliFixture(directory, fx.controlOrigin);
  const owner = await fx.session('designer');
  const pat = await issuePat(fx, owner, 'Partial scan', ['read', 'review']);
  await orca.configure({ workingCopyId: fx.a.workingCopyId, failedSibling: true });
  const env = bridgeCliEnv(fx, directory, { ...orca.env, DESIGN_T3_ENABLED: '0', TEST_BRIDGE_PAT: pat.secret });
  const worker = bridgeCli(fx, env, ['--pat-env', 'TEST_BRIDGE_PAT']);
  try {
    const headers = { ...owner.headers, [sessionIdeHeader]: 'orca' };
    await vi.waitFor(async () => expect(result(await fx.raw(copyAgentPath(fx.a.workingCopyId), headers), scopedAgentTargetsSchema))
      .toMatchObject({ providers: [{ providerId: 'orca', state: 'discovery_failed' }], selectionState: 'none',
        targets: [{ targetRef: 'orca_session_id:shared-fixture-chat', selectable: true }] }), { timeout: 15_000 });
    const foreign = result(await fx.raw(copyAgentPath(fx.b.workingCopyId), headers), scopedAgentTargetsSchema);
    expect(foreign.targets).toEqual([]);
    const destination = await selectTarget(fx, headers, 'orca');
    const note = await bridgeComment(fx, headers, 'Send to the verified sibling');
    await dispatchComment(fx, headers, note, destination);
    await vi.waitFor(async () => expect(await receipts(fx, headers, note.workingCopyId, note.threadId))
      .toMatchObject([{ dispatch: { destination, delivery: { status: 'accepted' } } }]), { timeout: 12_000 });
    expect(await orca.sends()).toMatchObject([{ target: destination.targetRef, body: expect.stringContaining('Send to the verified sibling') }]);
  } finally {
    await worker.close();
    await fx.close();
  }
}, 45_000);

it('keeps both chats in a small copy when a separate copy nearly fills a heartbeat', () => {
  const first = { workingCopyId: 'wc-first', projectKey: randomUUID() };
  const small = { workingCopyId: 'wc-small', projectKey: randomUUID() };
  const ads = (project: BridgeProject, count: number) => Array.from({ length: count }, (_, index) => {
    const item = bridgeTarget(project, project.projectKey + '-' + index);
    return { ...item, target: { ...item.target, targetRef: 'orca_session_id:' + project.workingCopyId + '-' + index } };
  });
  const large = ads(first, 63);
  const tail = ads(small, 2);
  const verified = [...large, ...tail];
  const discovered = [first, small].map(project => ({ project, providerId: 'orca', state: 'ready' } as const));
  const heartbeat = heartbeatInput.parse(boundedBridgeRoster(verified, discovered));
  expect(heartbeat.targets).toHaveLength(64);
  expect(heartbeat.targets.filter(row => row.project?.workingCopyId === small.workingCopyId)).toEqual(tail);
  expect(heartbeat.discoveries).toEqual([
    { project: first, providerId: 'orca', state: 'discovery_failed' },
    { project: small, providerId: 'orca', state: 'ready' },
  ]);
  const saved = (targets: Advertisement[]) => targets.map(advertisement => ({
    advertisement, ownerId: 'owner-fixture', installId: 'install-fixture', credentialRef: 'credential-fixture',
    generation: 1, deviceLabel: 'Workstation',
  }));
  const roster = (project: BridgeProject) => {
    const targets = saved(heartbeat.targets.filter(row => row.project?.workingCopyId === project.workingCopyId));
    const discoveries = heartbeat.discoveries.filter(row => row.project.workingCopyId === project.workingCopyId);
    return { targets, discoveries };
  };
  const { targets, discoveries } = roster(small);
  expect(scopedTargets(targets, null, 'orca', discoveries)).toMatchObject({
    selectedTarget: null, selectionState: 'none', targets: tail.map(({ target }) => ({ targetRef: target.targetRef })),
  });
  const restricted = roster(first);
  for (const preference of ['orca', 'auto'] as const) {
    expect(scopedTargets(restricted.targets.slice(0, 1), null, preference, restricted.discoveries))
      .toMatchObject({ selectedTarget: null, selectionState: 'none', providers: [{ providerId: 'orca', state: 'discovery_failed' }] });
  }
});
