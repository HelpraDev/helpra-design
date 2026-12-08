import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentCommentDispatchPayload } from '../../src/embed/types.js';
import { keyOfTarget } from '../../src/shared/agent-dispatch.js';
import { runT3, resolveT3Cli } from '../../src/service/agent/t3code-cli.js';
import { T3CodeConnector } from '../../src/service/agent/t3code.js';
import { alpha, beta, t3Fixture, type T3Fixture } from '../fixtures/t3code.js';

const payloadFixture: AgentCommentDispatchPayload = {
  schemaVersion: 1, dispatchId: 'dsp_' + 'b'.repeat(32), host: 'local-cli', targetAgentId: 't3code:thread:' + alpha,
  project: { projectId: 'design', workingCopyId: 'copy', name: 'Design fixture', contentRevision: 'sha256:' + '1'.repeat(64) },
  artboard: { canvasId: 'canvas', pageId: 'page', artboardId: 'board', name: 'Board', theme: 'dark',
    viewport: { width: 640, height: 480 }, isEmptySketch: false, isReference: false },
  comment: { threadId: 'thread', threadVersion: 1, text: 'A fixture message', anchor: {}, hasPencilDrawing: false },
  deepLink: 'https://design.example.org/?threadId=thread',
};

let root: string;
let fake: T3Fixture;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), 't3-send-')); fake = await t3Fixture(root); });
afterEach(async () => rm(root, { recursive: true, force: true }));

async function prepared(index = 0, payload = payloadFixture) {
  const connector = new T3CodeConnector({ env: fake.env, serviceRoot: root, baseDir: fake.directory }, root);
  const scope = { root, session: 'fixture', workingCopyId: 'copy', origin: 'https://design.example.org', userAgent: '', hostEnabled: false };
  const { targets } = await connector.listTargets(scope);
  const chosen = targets[index];
  if (!chosen) throw new Error('Fixture target missing');
  const resolved = await connector.resolveTarget(keyOfTarget(chosen.target), scope, chosen.identity);
  return resolved.prepare(payload, 1);
}

it('passes multiline Unicode and shell metacharacters as raw stdin beyond the Windows argv limit', async () => {
  const cli = await resolveT3Cli({ env: fake.env });
  if (!('command' in cli)) throw new Error('Missing test CLI');
  const text = ['Заметка ☕', '"quoted" & | ^ ! $(exit 7) \x60literal\x60', '内容'.repeat(18_000)].join('\r\n');
  const args = ['thread', 'send', alpha, '-', '--json'];
  expect(await runT3(cli.command, args, { env: fake.env, cwd: root, kind: 'send', stdin: text }))
    .toMatchObject({ outcome: 'ok' });
  expect(await fake.sends()).toEqual([{ id: alpha, args, body: text }]);
});

it('formats saved design context and maps started and queued outcomes', async () => {
  const a = await prepared();
  const b = await prepared(1);
  expect(await a.send()).toMatchObject({ status: 'accepted', externalRunId: 't3-run-fixture' });
  expect(await b.send()).toMatchObject({ status: 'queued', externalMessageId: 't3-message-fixture' });
  expect((await fake.sends()).map(entry => entry.id)).toEqual([alpha, beta]);
  expect((await fake.sends())[0]?.body.split('\n')).toHaveLength(4);
  expect((await fake.sends())[0]?.args).toEqual(['thread', 'send', alpha, '-', '--json', '--base-dir', fake.directory]);
});

it.each(['invalid', 'wrong-thread', 'steered', 'overflow', 'exit'])('keeps %s after spawn unknown', async sendMode => {
  await fake.configure({ sendMode });
  expect(await (await prepared()).send()).toMatchObject({ status: 'unknown', retry: 'none' });
  expect(await fake.sends()).toHaveLength(1);
});

it('classifies cancellation before spawn as failed and cancellation after stdin consumption as unknown', async () => {
  await fake.configure({ sendMode: 'hang' });
  const send = await prepared();
  expect(await send.send(AbortSignal.abort())).toMatchObject({ status: 'failed', retry: 'same-target' });
  expect(await fake.sends()).toHaveLength(0);
  const controller = new AbortController();
  const pending = send.send(controller.signal);
  try { await vi.waitFor(async () => expect(await fake.sends()).toHaveLength(1)); }
  finally { controller.abort(); }
  expect(await pending).toMatchObject({ status: 'unknown', retry: 'none' });
});

it('rejects an oversized full prompt before external I/O', async () => {
  const payload = { ...payloadFixture, comment: { ...payloadFixture.comment, text: 'x\n'.repeat(49_999) } };
  await expect(prepared(0, payload)).rejects.toMatchObject({ code: 'message_too_large', retry: 'none' });
  expect(await fake.sends()).toHaveLength(0);
});
