import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { agentDeliveryReceiptSchema } from '../../src/contracts/agent-delivery.js';
import { oauthPaths, oauthTokensSchema } from '../../src/contracts/external-credentials.js';
import { externalStateFiles } from '../../src/project/design-workspace.js';
import { BridgeJournal } from '../../src/service/external/bridge/journal.js';
import { unknownReport } from '../../src/service/external/bridge/local-providers.js';
import { secretDigest } from '../../src/service/external/sessions.js';
import { result } from '../fixtures/external-account.js';
import { bridgeComment, bridgePresence, dispatchComment, dispatchRoute, fixtureInstallation, openBridge, receiptHeaders, receipts,
  selectTarget, workIdentity } from '../fixtures/external-bridge.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { connectDevice, issuePat, tokenForm } from '../fixtures/external-oauth.js';

it('delivers a prepared comment after refreshing OAuth for the same grant', async () => {
  const fx = await externalEditorFixture();
  try {
    const { headers } = await fx.session('designer');
    const tokens = await connectDevice(fx, 'designer', {}, 'bridge');
    const installation = fixtureInstallation();
    const first = await openBridge(fx, tokens.access_token, { installation });
    const target = await selectTarget(fx, headers, 'orca');
    const comment = await bridgeComment(fx, headers, 'Pending through OAuth refresh');
    const pending = await dispatchComment(fx, headers, comment, target);
    expect(pending.delivery).toEqual({ phase: 'preparing' });

    const db = new DatabaseSync(path.join(fx.stateDir, externalStateFiles.database));
    try { db.prepare('UPDATE oauth_tokens SET expires_at = ? WHERE digest = ?').run(Date.now() - 1, secretDigest(tokens.access_token)); }
    finally { db.close(); }
    await first.ended;
    const refreshed = await fx.form(oauthPaths.token, tokenForm(fx.controlOrigin,
      { grant_type: 'refresh_token', refresh_token: tokens.refresh_token }, 'bridge'));
    expect(refreshed.status).toBe(200);
    const { access_token } = oauthTokensSchema.parse(JSON.parse(refreshed.body));
    const bridge = await openBridge(fx, access_token, { installation });
    expect(await bridge.next()).toMatchObject({ kind: 'deliver', dispatchId: pending.dispatchId, attempt: 1,
      payload: { comment: { text: 'Pending through OAuth refresh' } } });
  } finally { await fx.close(); }
}, 30_000);

it('delivers a prepared comment after a service restart with the same PAT', async () => {
  const fx = await externalEditorFixture();
  try {
    const browser = await fx.session('designer'), { headers } = browser;
    const { secret } = await issuePat(fx, browser, 'Bridge PAT', ['read', 'review']);
    const installation = fixtureInstallation();
    const first = await openBridge(fx, secret, { installation });
    const target = await selectTarget(fx, headers, 'orca');
    const comment = await bridgeComment(fx, headers, 'Pending through service restart');
    const pending = await dispatchComment(fx, headers, comment, target);
    expect(pending.delivery).toEqual({ phase: 'preparing' });

    await fx.restart();
    await first.ended;
    const bridge = await openBridge(fx, secret, { installation });
    expect(await bridge.next()).toMatchObject({ kind: 'deliver', dispatchId: pending.dispatchId, attempt: 1,
      payload: { comment: { text: 'Pending through service restart' } } });
  } finally { await fx.close(); }
}, 30_000);

it('recovers the durable outcome under a new generation and requires an explicit retry for unknown work', async () => {
  const fx = await externalEditorFixture();
  try {
    const browser = await fx.session('designer'), { headers } = browser;
    const pat = await issuePat(fx, browser, 'Bridge PAT', ['read', 'review']);
    const installation = fixtureInstallation();
    const first = await openBridge(fx, pat.secret, { installation });
    const target = await selectTarget(fx, headers, 'orca');
    const comment = await bridgeComment(fx, headers);
    const dispatch = await dispatchComment(fx, headers, comment, target);
    const work = await first.next();
    if (work?.kind !== 'deliver') throw new Error('Missing initial dispatch.');
    expect((await first.start(work)).status).toBe(200);
    expect((await first.start(work)).status).toBe(404);
    const journal = new BridgeJournal(fx.directory);
    await journal.save(work, { outcome: { status: 'accepted', externalMessageId: 'accepted-by-local-ide' } });
    first.close();
    await first.ended;
    await vi.waitFor(async () => expect((await receipts(fx, headers, comment.workingCopyId, comment.threadId))[0]?.dispatch.delivery)
      .toMatchObject({ status: 'unknown', retryable: false }));
    const second = await openBridge(fx, pat.secret, { installation });
    expect(second.lease.generation).toBe(first.lease.generation + 1);
    expect((await first.raw('result', { ...workIdentity(work), report: await journal.read(work) })).status).toBe(404);
    const recovery = await second.next();
    expect(recovery).toEqual({ kind: 'recover', ...workIdentity(work) });
    expect((await second.raw('result', { ...workIdentity(work), report: await journal.read(work) })).status).toBe(200);
    expect(await second.next()).toBeNull();
    expect(await dispatchComment(fx, headers, comment, target)).toMatchObject({ dispatchId: dispatch.dispatchId, attempt: 1,
      delivery: { status: 'accepted', externalMessageId: 'accepted-by-local-ide' } });
    const { threadId, ...message } = comment;
    expect((await fx.raw(dispatchRoute(threadId), receiptHeaders(headers), 'POST', { ...message, retry: true })).status).toBe(409);

    const uncertain = await bridgeComment(fx, headers, 'Uncertain dispatch');
    await dispatchComment(fx, headers, uncertain, target);
    const pending = await second.next();
    if (pending?.kind !== 'deliver') throw new Error('Missing second dispatch.');
    expect((await second.start(pending)).status).toBe(200);
    // Losing the process after hand-off leaves only the pre-send journal entry.
    await journal.save(pending, unknownReport);
    await fx.restart();
    await second.ended;
    expect((await bridgePresence(fx, headers)).connected).toBe(false);
    const third = await openBridge(fx, pat.secret, { installation });
    expect(third.lease.generation).toBe(second.lease.generation + 1);
    expect(await third.next()).toEqual({ kind: 'recover', ...workIdentity(pending) });
    expect((await third.raw('result', { ...workIdentity(pending), report: await journal.read(pending) })).status).toBe(200);
    expect(await third.next()).toBeNull();
    const { threadId: id, ...details } = uncertain;
    const response = await fx.raw(dispatchRoute(id), receiptHeaders(headers), 'POST', { ...details, retry: true });
    expect(result(response, z.object({ dispatch: agentDeliveryReceiptSchema })).dispatch).toMatchObject({ attempt: 2, delivery: { phase: 'preparing' } });
    expect(await third.next()).toMatchObject({ kind: 'deliver', attempt: 2, payloadHash: pending.payloadHash });
    third.close();
  } finally { await fx.close(); }
}, 35_000);
