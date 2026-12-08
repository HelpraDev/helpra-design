import { expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { scopedAgentTargetsSchema } from '../../src/contracts/agent-delivery.js';
import { bridgeChallengeSchema, bridgePath } from '../../src/contracts/bridge.js';
import { oauthPaths } from '../../src/contracts/external-credentials.js';
import { keyOfTarget } from '../../src/shared/agent-dispatch.js';
import { externalStateFiles } from '../../src/project/design-workspace.js';
import { secretDigest } from '../../src/service/external/sessions.js';
import { result, matchVersion } from '../fixtures/external-account.js';
import { bridgeComment, bridgePresence, copyAgentPath, dispatchComment, dispatchRoute,
  fixtureInstallation, openBridge, receiptHeaders, receipts, selectTarget, workIdentity } from '../fixtures/external-bridge.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { bearer, connectDevice, issuePat } from '../fixtures/external-oauth.js';

it('exposes personal bridge presence to browser sessions on the control origin only', async () => {
  const fixture = await externalEditorFixture();
  try {
    const owner = await fixture.session('designer');
    const route = '/api/bridge/presence';
    const response = await fixture.raw(route, owner.headers);
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({ ok: true, data: { origin: fixture.controlOrigin, connected: false, devices: [] } });
    expect((await fixture.raw(route)).status).toBe(401);
    expect((await fixture.raw(route, owner.headers, 'GET', undefined, true)).status).toBe(404);
    expect((await fixture.raw(route, fixture.bearer('designer', 'http').headers)).status).toBe(403);
  } finally { await fixture.close(); }
}, 30_000);

it('isolates equal IDs, installation proofs, selections and receipts across two collaborators', async () => {
  const fx = await externalEditorFixture();
  try {
    const alice = await fx.session('designer'), bob = await fx.session('client');
    const a = await issuePat(fx, alice, 'Alice PAT', ['read', 'review']);
    const b = await issuePat(fx, bob, 'Bob PAT', ['read', 'review']);
    const original = fixtureInstallation();
    const [left, other, right] = await Promise.all([
      openBridge(fx, a.secret, { installation: original, deviceLabel: 'Alice desktop' }),
      openBridge(fx, a.secret, { deviceLabel: 'Alice laptop', targets: [] }),
      openBridge(fx, b.secret, { installation: fixtureInstallation(original.installId), deviceLabel: 'Bob desktop' }),
    ]);
    const sameBrowserTab = '00000000-0000-4000-8000-000000000001';
    const aHeaders = { ...alice.headers, 'X-Helpra-Ui-Session': sameBrowserTab };
    const bHeaders = { ...bob.headers, 'X-Helpra-Ui-Session': sameBrowserTab };
    expect((await bridgePresence(fx, aHeaders)).devices.map(row => row.deviceLabel).sort()).toEqual(['Alice desktop', 'Alice laptop']);
    expect((await bridgePresence(fx, bHeaders)).devices.map(row => row.deviceLabel)).toEqual(['Bob desktop']);
    const route = copyAgentPath(fx.a.workingCopyId);
    const aTargets = await fx.raw(route, aHeaders);
    const bTargets = result(await fx.raw(route, bHeaders), scopedAgentTargetsSchema).targets;
    expect(aTargets.body).not.toContain('Bob desktop');
    expect(bTargets).toMatchObject([{ label: 'Review chat', environment: { label: 'Bob desktop' } }]);
    // Both users see the same native ID, which cannot resolve outside its owner's live installations.
    const foreign = bTargets[0];
    if (!foreign) throw new Error('Missing fixture target.');
    expect((await fx.raw(route + '/select', aHeaders, 'POST', { destination: keyOfTarget(foreign), expectedSelectionVersion: 0 })).status).toBe(404);
    const aTarget = await selectTarget(fx, aHeaders, 'orca', 'Alice desktop');
    expect(result(await fx.raw(route, bHeaders), scopedAgentTargetsSchema).selectedTarget).toBeNull();
    const bTarget = await selectTarget(fx, bHeaders, 'orca', 'Bob desktop');
    const bNote = await bridgeComment(fx, bHeaders, 'Bob private dispatch');
    const { threadId: bThread, ...bMessage } = bNote;
    // Addresses from Bob's receipt or his comment cannot be reused by Alice.
    expect((await fx.raw(dispatchRoute(bThread), receiptHeaders(aHeaders), 'POST', { ...bMessage, destination: aTarget })).status).toBe(404);
    const aNote = await bridgeComment(fx, aHeaders, 'Alice private dispatch');
    const [sentA, sentB] = await Promise.all([dispatchComment(fx, aHeaders, aNote, aTarget), dispatchComment(fx, bHeaders, bNote, bTarget)]);
    expect(sentA.dispatchId).not.toBe(sentB.dispatchId);
    expect(await receipts(fx, bHeaders, aNote.workingCopyId, aNote.threadId)).toEqual([]);
    expect(await receipts(fx, aHeaders, bNote.workingCopyId, bNote.threadId)).toEqual([]);
    expect(await other.next()).toBeNull();
    const aWork = await left.next(), bWork = await right.next();
    if (aWork?.kind !== 'deliver' || bWork?.kind !== 'deliver') throw new Error('Missing assigned work.');
    expect(aWork.payload.comment.text).toBe('Alice private dispatch');
    expect(bWork.payload.comment.text).toBe('Bob private dispatch');
    expect((await left.start(aWork)).status).toBe(200);
    const report = { outcome: { status: 'accepted', externalMessageId: 'local-receipt' } };
    expect((await right.raw('result', { ...workIdentity(aWork), report })).status).toBe(404);
    expect((await fx.raw(bridgePath + '/result', { ...left.headers, ...bearer(b.secret) }, 'POST', { ...workIdentity(aWork), report })).status).toBe(404);
    for (const field of ['externalMessageId', 'externalRunId']) {
      expect((await left.raw('result', { ...workIdentity(aWork), report: { outcome: {
        status: 'accepted', [field]: '/private/workstation/C02-screenshot.png',
      } } })).status).toBe(400);
    }
    expect((await left.raw('result', { ...workIdentity(aWork), report })).status).toBe(200);
    expect(await receipts(fx, aHeaders, aNote.workingCopyId, aNote.threadId)).toMatchObject([{ dispatch: { delivery: { status: 'accepted' } } }]);

    const next = result(await fx.raw(bridgePath + '/challenge', bearer(a.secret), 'POST', { installId: original.installId }), bridgeChallengeSchema);
    const impostor = fixtureInstallation(original.installId);
    expect((await fx.raw(bridgePath + '/register', bearer(a.secret), 'POST', { installId: original.installId, nonce: next.nonce,
      publicKey: impostor.publicKey, proof: impostor.sign(next), deviceLabel: 'Impostor' })).status).toBe(404);
    expect((await fx.raw(bridgePath + '/register', bearer(a.secret), 'POST', left.registration)).status).toBe(404);
    expect((await fx.raw(oauthPaths.tokens + '/' + a.token.id, { ...alice.headers, ...matchVersion(a.token.version) }, 'DELETE')).status).toBe(200);
    await Promise.all([left.ended, other.ended]);
    expect((await bridgePresence(fx, aHeaders)).connected).toBe(false);
    expect((await bridgePresence(fx, bHeaders)).connected).toBe(true);
    expect((await right.start(bWork)).status).toBe(200);
    expect((await right.raw('result', { ...workIdentity(bWork), report })).status).toBe(200);
    right.close();
  } finally { await fx.close(); }
}, 35_000);

it('releases a full queue when its PAT is revoked and delivers through the same installation with a replacement PAT', async () => {
  const fx = await externalEditorFixture();
  try {
    const owner = await fx.session('designer'), { headers } = owner;
    const pat = await issuePat(fx, owner, 'Original PAT', ['read', 'review']);
    const installation = fixtureInstallation();
    const original = await openBridge(fx, pat.secret, { installation });
    const target = await selectTarget(fx, headers, 'orca');
    const pending = [];
    for (let index = 0; index < 32; index++) {
      const comment = await bridgeComment(fx, headers, 'Pending comment ' + index);
      expect(await dispatchComment(fx, headers, comment, target)).toMatchObject({ delivery: { phase: 'preparing' } });
      pending.push(comment);
    }
    const fresh = await bridgeComment(fx, headers, 'Send with the replacement PAT');
    const { threadId, ...message } = fresh;
    expect((await fx.raw(dispatchRoute(threadId), receiptHeaders(headers), 'POST', { ...message, destination: target })).status).toBe(404);

    expect((await fx.raw(oauthPaths.tokens + '/' + pat.token.id, { ...headers, ...matchVersion(pat.token.version) }, 'DELETE')).status).toBe(200);
    await original.ended;
    const replacement = await issuePat(fx, owner, 'Replacement PAT', ['read', 'review']);
    const bridge = await openBridge(fx, replacement.secret, { installation });
    const destination = await selectTarget(fx, headers, 'orca');
    const dispatch = await dispatchComment(fx, headers, fresh, destination);
    const work = await bridge.next();
    expect(work).toMatchObject({ kind: 'deliver', dispatchId: dispatch.dispatchId, payload: { comment: { text: 'Send with the replacement PAT' } } });
    if (work?.kind !== 'deliver') throw new Error('Replacement bridge did not receive the dispatch.');
    expect((await bridge.start(work)).status).toBe(200);
    expect((await bridge.raw('result', { ...workIdentity(work), report: { outcome: { status: 'accepted' } } })).status).toBe(200);
    expect(await receipts(fx, headers, fresh.workingCopyId, threadId)).toMatchObject([{ dispatch: { delivery: { status: 'accepted' } } }]);
    for (const comment of pending) {
      expect(await receipts(fx, headers, comment.workingCopyId, comment.threadId)).toMatchObject([
        { dispatch: { delivery: { phase: 'settled', status: 'failed', code: 'target_unavailable', retryable: false } } },
      ]);
    }
    expect(await bridge.next()).toBeNull();
  } finally { await fx.close(); }
}, 35_000);

it('withdraws affected targets after OAuth grant expiry, project access loss and a hung lease', async () => {
  const fx = await externalEditorFixture();
  try {
    const a = await fx.session('client'), b = await fx.session('designer');
    const auth = await connectDevice(fx, 'client', {}, 'bridge');
    const other = await issuePat(fx, b, 'Other PAT', ['read', 'review']);
    const installation = fixtureInstallation();
    const [left, right] = await Promise.all([openBridge(fx, auth.access_token), openBridge(fx, other.secret, { installation })]);
    const leftTarget = await selectTarget(fx, a.headers, 'orca');
    const leftComment = await bridgeComment(fx, a.headers, 'Under an expiring grant');
    expect(await dispatchComment(fx, a.headers, leftComment, leftTarget)).toMatchObject({ delivery: { phase: 'preparing' } });
    const observed = await fx.store.oauth({ action: 'authenticate', issuer: fx.controlOrigin,
      digest: secretDigest(auth.access_token), resource: 'bridge', touch: false, now: Date.now() });
    if (!observed) throw new Error('Expected an active OAuth grant.');
    expect(observed.expiresAt).toBeGreaterThan(Date.now());
    expect((await fx.raw('/api/identity', bearer(auth.access_token))).status).toBe(401);
    expect((await fx.raw(bridgePath + '/projects?token=secret', bearer(auth.access_token))).status).toBe(401);
    const db = new DatabaseSync(path.join(fx.stateDir, externalStateFiles.database));
    try { db.prepare('UPDATE device_grants SET expires_at = ? WHERE id = ?').run(Date.now() - 1, observed.credentialRef); }
    finally { db.close(); }
    await left.ended;
    expect((await bridgePresence(fx, a.headers)).connected).toBe(false);
    expect((await bridgePresence(fx, b.headers)).connected).toBe(true);
    await vi.waitFor(async () => expect(await receipts(fx, a.headers, leftComment.workingCopyId, leftComment.threadId))
      .toMatchObject([{ dispatch: { delivery: { phase: 'settled', status: 'failed', retryable: false } } }]));
    const newAuth = await connectDevice(fx, 'client', {}, 'bridge');
    const newLeft = await openBridge(fx, newAuth.access_token);
    expect((await bridgePresence(fx, a.headers)).connected).toBe(true);
    expect(await fx.store.access({ action: 'removeMembership', projectKey: fx.a.projectKey, userId: fx.memberIds.client, expectedVersion: 1 })).toMatchObject({ version: null });
    await newLeft.ended;
    expect((await bridgePresence(fx, a.headers)).connected).toBe(false);
    expect((await bridgePresence(fx, b.headers)).connected).toBe(true);
    expect((await fx.raw(copyAgentPath(fx.a.workingCopyId), a.headers)).status).toBe(404);
    const rightTarget = await selectTarget(fx, b.headers, 'orca');
    const rightComment = await bridgeComment(fx, b.headers, 'Under an expiring lease');
    const pending = await dispatchComment(fx, b.headers, rightComment, rightTarget);
    expect(await right.next()).toMatchObject({ kind: 'deliver', dispatchId: pending.dispatchId });
    const leaseDb = new DatabaseSync(path.join(fx.stateDir, externalStateFiles.database));
    try { leaseDb.prepare('UPDATE bridge_sessions SET lease_expires = ? WHERE session_id = ?').run(Date.now() - 1, right.lease.sessionId); }
    finally { leaseDb.close(); }
    await right.ended;
    await vi.waitFor(async () => expect((await bridgePresence(fx, b.headers)).connected).toBe(false));
    expect(await receipts(fx, b.headers, rightComment.workingCopyId, rightComment.threadId))
      .toMatchObject([{ dispatch: { dispatchId: pending.dispatchId, delivery: { phase: 'preparing' } } }]);
    const replacement = await openBridge(fx, other.secret, { installation });
    expect(await replacement.next()).toMatchObject({ kind: 'deliver', dispatchId: pending.dispatchId, attempt: 1 });
  } finally { await fx.close(); }
}, 30_000);
