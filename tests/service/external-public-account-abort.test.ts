import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { adminPath, invitePath, issue, matchVersion, result, verifyPath } from '../fixtures/external-account.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';

function gate() {
  let open = () => {};
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

it.each(['accept', 'confirm-new'] as const)('keeps the token and previous session when HTTP %s disconnects in the write fence', async action => {
  const endpoint = action === 'accept' ? invitePath + '/accept' : verifyPath + '/confirm-new';
  const disconnected = gate();
  const fixture = await externalEditorFixture({ observeControlRequest(request, response) {
    if (request.method === 'POST' && request.url === endpoint) response.once('close', disconnected.open);
  } });
  const release = gate();
  try {
    const actor = await fixture.session('admin');
    const email = action + '-disconnect@example.test';
    const recoveryPath = `${adminPath}/users/${fixture.memberIds.developer}/recovery`;
    const secret = action === 'accept' ? (await issue(fixture, actor.headers, email)).token
      : new URL(result(await fixture.raw(recoveryPath, { ...actor.headers, ...matchVersion(1) }, 'POST',
        { email, currentPassword: admin.password }), z.object({ url: z.url() })).url).hash.slice(1);
    const input = action === 'accept' ? { secret, email, name: 'New account', password: admin.password }
      : { secret, password: admin.password };
    const fence = fixture.editor.accountPorts.writes;
    const blocked = fence.run(() => release.wait);
    const queued = gate();
    const run = fence.run.bind(fence);
    const spy = vi.spyOn(fence, 'run').mockImplementation(write => {
      const waiting = run(write);
      queued.open();
      return waiting;
    });
    try {
      const abort = new AbortController();
      const reply = fixture.raw(endpoint, actor.headers, 'POST', input, false, abort.signal);
      const aborted = expect(reply).rejects.toMatchObject({ code: 'ABORT_ERR' });
      await queued.wait;
      abort.abort();
      await aborted;
      await disconnected.wait;
    } finally {
      spy.mockRestore();
      release.open();
      await blocked;
      await fence.drain();
    }
    expect((await fixture.raw('/api/identity', actor.headers)).status).toBe(200);
    expect((await fixture.raw(endpoint, actor.headers, 'POST', input)).status).toBe(action === 'accept' ? 201 : 200);
    expect((await fixture.raw('/api/identity', actor.headers)).status).toBe(401);
  } finally {
    release.open();
    await fixture.close();
  }
});
