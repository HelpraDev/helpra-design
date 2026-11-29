import { mkdtemp, mkdir, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { DesignError } from '../../src/contracts/common.js';
import { createDemoProject } from '../../src/project/index.js';
import { ProjectWorkspace } from '../../src/project/workspace.js';
import { createRendererService } from '../../src/render/index.js';
import { createReviewService } from '../../src/review/index.js';
import { createService } from '../../src/service/index.js';
import { AgentDispatchService } from '../../src/service/agent/dispatch.js';
import { discoverOrca, orcaCommand, resolveOrcaCli, sendToOrca } from '../../src/service/agent/orca.js';
import { commentDispatchId, deliverWebhook } from '../../src/service/agent/payload.js';
import * as agentPayload from '../../src/service/agent/payload.js';
import { DispatchReceipts } from '../../src/service/agent/receipts.js';
import { commentEvents, forwardBridgeEvent, runOrcaBridge } from '../../src/service/agent/orca-bridge.js';
import type { Thread } from '../../src/contracts/review.js';
import type { AgentCommentDispatchPayload } from '../../src/embed/index.js';
import { fakeOrca } from '../fixtures/orca.js';

const electron = 'Mozilla/5.0 Chromium/140 Electron/36.0';
const origin = 'https://design.example.org';
const id = commentDispatchId('copy', 'thread', 'message');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1cAAAAASUVORK5CYII=', 'base64');
const payload: AgentCommentDispatchPayload = {
  schemaVersion: 1, dispatchId: id, host: 'remote-webhook', targetAgentId: 'term_fixture',
  project: { projectId: 'project', workingCopyId: 'copy', name: 'Demo', contentRevision: 'revision' },
  artboard: { canvasId: 'canvas', pageId: 'page', artboardId: 'artboard', name: 'Demo frame', viewport: { width: 640, height: 480 }, theme: 'light', isEmptySketch: true, isReference: false },
  comment: { threadId: 'thread', threadVersion: 1, text: 'Move this button\r\nKeep its width\n\nAlign the labels', hasPencilDrawing: false, anchor: { hints: { relativePoint: { x: 1.4, y: 2.6 } } } },
  deepLink: origin + '/?threadId=thread',
};

test('CLI picks platform names, rejects GNOME and refuses shell command strings', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'design-orca-resolver-'));
  try {
    for (const executable of ['orca-ide', 'orca', 'orca.exe']) await writeFile(path.join(root, executable), '', { mode: 0o700 });
    const env = { PATH: root };
    expect(await resolveOrcaCli('linux', env)).toBe(path.join(root, 'orca-ide'));
    expect(await resolveOrcaCli('darwin', env)).toBe(path.join(root, 'orca'));
    expect(await resolveOrcaCli('win32', env)).toBe(path.join(root, 'orca.exe'));
    expect(await resolveOrcaCli('linux', { PATH: root, ORCA_CLI_COMMAND: '/usr/bin/orca' })).toBeUndefined();
    expect(await resolveOrcaCli('linux', { PATH: root, ORCA_CLI_COMMAND: 'orca-ide --evil' })).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Orca CLI child inherits routing but no caller session identity', async () => {
  const sessionKeys = [
    'ORCA_AGENT_SESSION_ID', 'ORCA_AGENT_SESSION_SPAWN_TOKEN', 'ORCA_BOT_TOOLS_TOKEN',
    'ORCA_STRUCTURED_SESSION', 'ORCA_SESSION_ID', 'ORCA_DISPATCH_ID', 'ORCA_TASK_ID',
    'ORCA_CONSUMER_ID', 'ORCA_CONVERSATION_ID', 'ORCA_BOT_ID', 'ORCA_BOT_NAME',
  ];
  const routing = { ORCA_CLI_COMMAND: 'fixture-orca', ORCA_ENVIRONMENT: 'fixture-environment', PATH: path.dirname(process.execPath) };
  const keys = [...sessionKeys, ...Object.keys(routing)];
  try {
    for (const key of sessionKeys) vi.stubEnv(key, 'fixture-session');
    for (const [key, value] of Object.entries(routing)) vi.stubEnv(key, value);
    const run = orcaCommand(process.execPath);
    const result = await run(['-e', `
      const keys = ${JSON.stringify(keys)};
      const result = Object.fromEntries(keys.map(key => [key, process.env[key]]));
      console.log(JSON.stringify({ ok: true, result }));
    `]);
    expect(result).toEqual(routing);
    expect(process.env.ORCA_AGENT_SESSION_ID).toBe('fixture-session');
  } finally {
    vi.unstubAllEnvs();
  }
});

test('daemon delivery passes an explicit Helpra Design sender to Orca', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'design-orca-sender-'));
  let body = '';
  const run = vi.fn(async (args: string[]) => {
    body = await readFile(args[args.indexOf('--body-file') + 1] ?? '', 'utf8');
    return { messageId: 'mail-fixture' };
  });
  try {
    expect(await sendToOrca(run, root, payload.targetAgentId, payload)).toBe('mail-fixture');
    expect(run).toHaveBeenCalledExactlyOnceWith([
      'orchestration', 'send', '--from', 'helpra-design', '--to', payload.targetAgentId,
      '--type', 'handoff', '--subject', 'Helpra Design comment', '--thread-id', payload.dispatchId,
      '--body-file', expect.stringMatching(/comment\.md$/), '--json',
    ]);
    expect(body).toBe([
      '**Demo** · `Demo frame` (640×480, light) · empty sketch',
      '> Move this button', '> Keep its width', '> ', '> Align the labels',
      '`copy` · `artboard` · `thread` · `(1, 3)`', payload.deepLink,
    ].join('\n'));
    expect(body).not.toMatch(/data:image\/|base64,|"schemaVersion"/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test.each([1, 2])('Orca handoff lists accessible files for %i attached images', async count => {
  const root = await mkdtemp(path.join(tmpdir(), 'design-orca-images-'));
  const dataBase64 = png.toString('base64');
  const attachment = { attachmentId: 'attachment', fileName: 'reference.png', mimeType: 'image/png' as const,
    url: origin + '/image', resourceUri: 'helpra-design://resources/attachment', dataBase64 };
  let body = '';
  const run = vi.fn(async (args: string[]) => {
    expect(args).not.toContain('--file');
    body = await readFile(args[args.indexOf('--body-file') + 1] ?? '', 'utf8');
    return { messageId: 'mail-fixture' };
  });
  const attachments = Array.from({ length: count }, () => attachment);
  const screenshot = count > 1 ? { hasPencilDrawing: true, screenshotPngBase64: dataBase64 } : {};
  try {
    await expect(sendToOrca(run, root, payload.targetAgentId, {
      ...payload, comment: { ...payload.comment, ...screenshot, text: 'Move this button', attachments },
    })).resolves.toBe('mail-fixture');
    expect(body).not.toMatch(/data:image\/|base64,|"schemaVersion"/);
    expect(body.split('\n')).toHaveLength(5);
    const paths = body.split('\n').at(-1)?.match(/(?<=`)[^`]+\.png(?=`)/g) ?? [];
    expect(paths).toHaveLength(count > 1 ? count + 1 : count);
    for (const file of paths) await expect(readFile(file)).resolves.toEqual(png);
    if (count > 1) expect(paths.some(file => file.endsWith('C02-screenshot.png'))).toBe(true);
    expect(new Set(paths).size).toBe(paths.length);
    expect(await readdir(path.join(root, 'tmp'))).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Orca handoff retains the MCP resource when a large image has no inline bytes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'design-orca-resource-'));
  const resourceUri = 'helpra-design://resources/attachment';
  const run = vi.fn(async (args: string[]) => {
    const body = await readFile(args[args.indexOf('--body-file') + 1] ?? '', 'utf8');
    expect(body).toBe([
      '**Demo** · `Demo frame` (640×480, light) · empty sketch',
      '> Move this button', '> Keep its width', '> ', '> Align the labels',
      '`copy` · `artboard` · `thread` · `(1, 3)`', payload.deepLink,
      'Files: `1-large.webp` `helpra-design://resources/attachment`',
    ].join('\n'));
    return {};
  });
  try {
    await sendToOrca(run, root, payload.targetAgentId, {
      ...payload, comment: { ...payload.comment, attachments: [{
        attachmentId: 'attachment', fileName: 'large.webp', mimeType: 'image/webp', url: origin + '/image', resourceUri,
      }] },
    });
    expect(run).toHaveBeenCalledOnce();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Orca removes a rejected attempt’s image copies and preserves copies with an unknown outcome', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'design-orca-image-cleanup-'));
  const screenshot = { ...payload, comment: { ...payload.comment, screenshotPngBase64: png.toString('base64') } };
  const images = path.join(root, 'orca-comment-images');
  const unknown = new Error('No delivery acknowledgement');
  const declined = new DesignError('service_unavailable', 'Orca declined the comment delivery');
  try {
    await expect(sendToOrca(vi.fn().mockRejectedValue(unknown), root, payload.targetAgentId, screenshot)).rejects.toBe(unknown);
    const before = await readdir(images);
    expect(before).toHaveLength(1);
    let rejectedCopy = '';
    const reject = vi.fn(async (args: string[]) => {
      const body = await readFile(args[args.indexOf('--body-file') + 1] ?? '', 'utf8');
      rejectedCopy = body.match(/(?<=`)[^`]+C02-screenshot\.png(?=`)/)?.[0] ?? '';
      expect(await readFile(rejectedCopy)).toEqual(png);
      throw declined;
    });
    await expect(sendToOrca(reject, root, payload.targetAgentId, screenshot)).rejects.toBe(declined);
    expect(await readdir(images)).toEqual(before);
    await expect(readFile(rejectedCopy)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(path.join(images, before[0] ?? '', 'C02-screenshot.png'))).toEqual(png);
    expect(await readdir(path.join(root, 'tmp'))).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test.each(['send', 'service startup'])('Orca expires old image copies on %s and preserves recent copies', async trigger => {
  const root = await mkdtemp(path.join(tmpdir(), 'design-orca-image-expiry-'));
  const images = path.join(root, 'orca-comment-images');
  const oldDirectories = [id, id + '-Ab12cD'].map(name => path.join(images, name));
  const recentDirectory = path.join(images, commentDispatchId('copy', 'thread', 'recent-message') + '-Ab34cD');
  try {
    for (const directory of [...oldDirectories, recentDirectory]) {
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, 'C02-screenshot.png'), png);
    }
    const yesterday = new Date(Date.now() - 25 * 60 * 60 * 1000);
    for (const directory of oldDirectories) await utimes(directory, yesterday, yesterday);
    if (trigger === 'send') {
      await sendToOrca(vi.fn().mockResolvedValue({ messageId: 'mail-fixture' }), root, payload.targetAgentId, payload);
    } else {
      const service = await createService({ stateDir: root });
      await service.close();
    }
    expect(await readdir(images)).toEqual([path.basename(recentDirectory)]);
    expect(await readFile(path.join(recentDirectory, 'C02-screenshot.png'))).toEqual(png);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Orca still sends a four-line text comment when the image cache cannot be read', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'design-orca-unreadable-cache-'));
  const run = vi.fn(async (args: string[]) => {
    const body = await readFile(args[args.indexOf('--body-file') + 1] ?? '', 'utf8');
    expect(body.split('\n')).toEqual([
      '**Demo** · `Demo frame` (640×480, light) · empty sketch', '> Move this button',
      '`copy` · `artboard` · `thread` · `(1, 3)`', payload.deepLink,
    ]);
    return { messageId: 'mail-fixture' };
  });
  try {
    await writeFile(path.join(root, 'orca-comment-images'), 'not a directory');
    const service = await createService({ stateDir: root });
    await service.close();
    await expect(sendToOrca(run, root, payload.targetAgentId, {
      ...payload, comment: { ...payload.comment, text: 'Move this button' },
    })).resolves.toBe('mail-fixture');
    expect(run).toHaveBeenCalledOnce();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('discovery requires an Electron page, active workspace, matching URL, and open agent', async () => {
  const { run, state } = fakeOrca();
  const spy = vi.fn(run);
  expect(await discoverOrca(spy, state.origin, 'Chrome/140')).toEqual([]);
  expect(spy).not.toHaveBeenCalled();
  expect(await discoverOrca(spy, 'http://localhost:9999', electron)).toEqual([]);
  state.active = false;
  expect(await discoverOrca(spy, state.origin, electron)).toEqual([]);
  state.active = true;
  state.agentOpen = false;
  expect(await discoverOrca(spy, state.origin, electron)).toEqual([]);
  state.agentOpen = true;
  state.activePane = 'shell';
  expect(await discoverOrca(spy, state.origin, electron)).toEqual([]);
  state.activePane = 'none';
  expect(await discoverOrca(spy, state.origin, electron)).toEqual([]);
  state.chatOpen = true;
  expect(await discoverOrca(spy, state.origin, electron)).toMatchObject([
    { ideId: 'orca', currentAgent: { targetRef: 'orca_session_id:fixture' } },
  ]);
  state.chatOpen = false;
  state.activePane = 'agent';
  expect(await discoverOrca(spy, state.origin.replace('localhost', '127.0.0.1'), electron)).toMatchObject([
    { ideId: 'orca', hasOpenAgent: true, currentAgent: { targetRef: state.targetRef } },
  ]);
});

test('webhook signs the exact body and uses a stable idempotency key', async () => {
  const secret = randomUUID();
  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 202, headers: { 'X-Helpra-Message-Id': 'accepted' } }));
  expect(await deliverWebhook({ url: origin + '/hook', secret }, payload, request)).toBe('accepted');
  const init = request.mock.calls[0]?.[1];
  const headers = new Headers(init?.headers);
  expect(headers.get('Idempotency-Key')).toBe(id);
  expect(headers.get('X-Helpra-Dispatch-Signature')).toBe('sha256=' + createHmac('sha256', secret)
    .update(headers.get('X-Helpra-Dispatch-Timestamp') + '.' + JSON.stringify(payload)).digest('hex'));
  expect(init?.redirect).toBe('error');
  await expect(deliverWebhook({ url: origin + '/hook', secret }, payload, vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 })))).rejects.toThrow();
});

test.each([
  { scenario: 'legacy receipt with a configured endpoint', recipient: 'webhook', configured: true, delivered: true },
  { scenario: 'legacy receipt without a configured endpoint', recipient: 'webhook', configured: false, delivered: false },
  { scenario: 'receipt pinned to a different endpoint', recipient: 'wh_' + '0'.repeat(64), configured: true, delivered: false },
])('webhook retry preserves the channel for a $scenario', async ({ recipient, configured, delivered }) => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'design-webhook-retry-'));
  const workspace = new ProjectWorkspace({ stateDir });
  const renderer = createRendererService({ workspace, stateDir });
  const review = createReviewService(workspace, { evidence: {
    getRender: vi.fn(), inspectDom: vi.fn(), getCapture: vi.fn(), getValidation: vi.fn(), readResource: vi.fn(),
  } });
  const date = new Date().toISOString();
  const workingCopyId = payload.project.workingCopyId;
  const threadId = payload.comment.threadId;
  const messageId = 'message';
  const thread: Thread = {
    schemaVersion: 1, id: threadId, projectId: payload.project.projectId, threadVersion: 1, status: 'open',
    target: { kind: 'node', projectId: payload.project.projectId, artboardId: payload.artboard.artboardId, nodeId: 'button' },
    changeScope: { kind: 'project' },
    createdAt: date, updatedAt: date, messages: [{ id: messageId, author: 'human', body: payload.comment.text, createdAt: date }],
    observed: { contentRevision: 'sha256:' + '0'.repeat(64), renderId: 'render', theme: 'light',
      viewport: payload.artboard.viewport, scenario: 'default', scroll: { x: 0, y: 0 } },
  };
  vi.spyOn(review, 'getThread').mockResolvedValue(thread);
  const build = vi.spyOn(agentPayload, 'commentPayload').mockImplementation(async (_workspace, _review, _renderer, _origin, receipt, _thread, host) => ({
    ...payload, host, dispatchId: receipt.dispatchId, targetAgentId: receipt.recipient,
  }));
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 202 }));
  const url = 'https://webhook.example.org/comments';
  const orca = vi.fn(fakeOrca().run);
  const service = new AgentDispatchService({
    workspace, renderer, review, remote: true, orca, origin: () => origin,
    sessionsDir: path.join(stateDir, 'ui-sessions'), webhook: configured ? { url, secret: randomUUID() } : undefined,
  });
  const receipts = new DispatchReceipts(stateDir);
  const currentRecipient = 'wh_' + createHash('sha256').update(url).digest('hex');
  try {
    await receipts.change(id, () => ({
      dispatchId: id, workingCopyId, threadId, messageId, targetId: 'webhook', targetName: 'Webhook',
      recipient, attempt: 1, owner: 'previous-instance', status: 'failed', started: true,
      errorCode: 'delivery_failed', updatedAt: date,
    }));
    await service.dispatch(threadId, { workingCopyId, messageId, ideId: 'orca', retry: true }, {
      session: randomUUID(), origin, userAgent: electron, hostEnabled: false,
    });
    await service.drain();
    expect((await receipts.read())[id]).toMatchObject({
      targetId: 'webhook', recipient: delivered ? currentRecipient : recipient, attempt: 2, status: delivered ? 'delivered' : 'failed',
    });
    expect(orca).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(delivered ? 1 : 0);
    if (delivered) {
      const [endpoint, init] = request.mock.calls[0] ?? [];
      expect(endpoint).toBe(url);
      expect(init?.redirect).toBe('error');
      expect(new Headers(init?.headers).get('Idempotency-Key')).toBe(id);
      expect(JSON.parse(String(init?.body))).toMatchObject({ host: 'remote-webhook', targetAgentId: currentRecipient });
    }
  } finally {
    await service.drain();
    build.mockRestore();
    request.mockRestore();
    await renderer.close();
    await workspace.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('SSE bridge validates fragmented events and journals the forwarding outcome', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'design-bridge-'));
  const { run, state } = fakeOrca();
  state.origin = origin;
  const data = JSON.stringify({ attempt: 1, payload });
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const bytes = new TextEncoder();
      controller.enqueue(bytes.encode(': connect\n\nevent: comment\ndata: ' + data.slice(0, 100)));
      controller.enqueue(bytes.encode(data.slice(100) + '\n\n'));
      controller.close();
    },
  });
  try {
    for await (const event of commentEvents(stream)) {
      const options = { directory: root, origin, targetRef: state.targetRef, run };
      expect(await forwardBridgeEvent(event, { ...options, targetRef: 'term_other' })).toEqual({ delivered: false });
      expect(await forwardBridgeEvent(event, options)).toEqual({ delivered: true, messageId: 'mail-fixture' });
      expect(await forwardBridgeEvent(event, options)).toEqual({ delivered: true, messageId: 'mail-fixture' });
    }
    expect(state.sent).toHaveLength(1);
    expect(state.sent[0]).toContain(payload.deepLink);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('orca-bridge registers an open workspace and acknowledges SSE with the same credential', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'design-orca-bridge-'));
  const { state, run } = fakeOrca();
  state.origin = origin;
  const controller = new AbortController();
  const token = randomUUID();
  let registration: unknown;
  let acknowledgement: unknown;
  const request: typeof fetch = async (resource, init) => {
    const headers = new Headers(init?.headers);
    expect(headers.get('Authorization')).toBe('Bearer ' + token);
    const input: unknown = JSON.parse(String(init?.body));
    if (String(resource) === origin + '/api/orca-bridge/events') {
      registration = input;
      return new Response('event: comment\ndata: ' + JSON.stringify({ attempt: 1, payload }) + '\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    expect(String(resource)).toBe(origin + '/api/orca-bridge/' + id + '/result');
    acknowledgement = input;
    controller.abort();
    return new Response(null, { status: 200 });
  };
  const deadline = setTimeout(() => controller.abort(), 3000);
  try {
    await runOrcaBridge({ directory, origin, token, signal: controller.signal, command: run, request });
    expect(registration).toMatchObject({ targetRef: state.targetRef, bridgeId: expect.any(String) });
    expect(acknowledgement).toMatchObject({ attempt: 1, delivered: true, messageId: 'mail-fixture' });
    expect(state.sent).toHaveLength(1);
  } finally { clearTimeout(deadline); await rm(directory, { recursive: true, force: true }); }
});

test('browser detection, saved IDE, concurrent dispatch and restart replay use one mailbox message', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'design-orca-api-'));
  const stateDir = path.join(root, 'state'), projectRoot = path.join(root, 'project');
  const { run, state } = fakeOrca();
  const start = () => createService({ stateDir, orcaCommand: run });
  let service = await start();
  const headers = { 'Content-Type': 'application/json', 'User-Agent': electron, 'x-helpra-ui-session': randomUUID() };
  let finish = () => {};
  const gate = new Promise<void>(resolve => { finish = resolve; });
  state.beforeSend = () => gate;
  try {
    state.origin = service.controlOrigin;
    const request = (route: string, body?: unknown) => fetch(service.controlOrigin + route, { headers, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
    expect(await (await request('/api/agent-targets')).json()).toMatchObject({ data: { status: 'detected', selectedIdeId: 'orca' } });
    expect((await request('/api/agent-targets', { ideId: 'orca' })).status).toBe(200);
    expect((await request('/api/agent-targets/select', { ideId: 'orca' })).status).toBe(200);
    const sessionFiles = await import('node:fs/promises').then(fs => fs.readdir(path.join(stateDir, 'ui-sessions')));
    expect(sessionFiles).toHaveLength(1);
    expect((await readFile(path.join(stateDir, 'ui-sessions', sessionFiles[0] ?? ''), 'utf8'))).toContain('"selectedIde": "orca"');
    await mkdir(projectRoot);
    await createDemoProject(projectRoot);
    const opened = await service.operations.execute('design_open_project', { rootPath: projectRoot }, { kind: 'human', trustedLocal: true });
    if (!opened.ok) throw new Error(opened.error.code);
    const { workingCopyId, projectId } = opened.data;
    const rendered = await service.operations.execute('design_render', { workingCopyId, artboardId: 'artboard-landing-desktop' }, { kind: 'human', trustedLocal: true });
    if (!rendered.ok) throw new Error(rendered.error.code);
    const { renderId, theme, contentRevision, viewport, scenario } = rendered.data;
    const created = await service.operations.execute('design_create_comment', {
      workingCopyId, target: { kind: 'region', artboardId: 'artboard-landing-desktop', projectId, rect: { x: 20, y: 20, width: 80, height: 60 } },
      body: 'Review this region', observed: { contentRevision, renderId, theme, viewport, scenario, scroll: { x: 0, y: 0 } },
    }, { kind: 'human', trustedLocal: true });
    if (!created.ok || !created.data.messages[0]) throw new Error(created.ok ? 'Message missing' : created.error.code);
    const thread = created.data, messageId = created.data.messages[0].id;
    const input = { workingCopyId, messageId, ideId: 'orca' };
    const route = '/api/comments/' + thread.id + '/dispatch-agent';
    const status = '/api/working-copies/' + workingCopyId + '/comments/' + thread.id + '/dispatches';
    const responses = await Promise.all([request(route, input), request(route, input)]);
    for (const response of responses) expect(await response.json()).toMatchObject({ data: { dispatch: { status: 'queued' } } });
    await vi.waitFor(() => expect(state.sent).toHaveLength(1));
    expect(state.sent[0]).toContain('artboardId=artboard-landing-desktop');
    expect(state.sent[0]).toContain('Review this region');
    finish();
    await vi.waitFor(async () => {
      expect(await (await request(status)).json()).toMatchObject({ data: [{ messageId, dispatch: { status: 'delivered' } }] });
    });
    await service.close();
    service = await start();
    state.origin = service.controlOrigin;
    expect(await (await request(route, { ...input, retry: true })).json()).toMatchObject({ data: { dispatch: { status: 'delivered' } } });
    expect(state.sent).toHaveLength(1);

    const reply = await service.operations.execute('design_reply_comment', {
      workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion, body: 'Retry this same delivery',
    }, { kind: 'human', trustedLocal: true });
    if (!reply.ok) throw new Error(reply.error.code);
    const retryMessageId = reply.data.messages.at(-1)?.id;
    if (!retryMessageId) throw new Error('Message missing');
    const retryId = commentDispatchId(workingCopyId, thread.id, retryMessageId);
    const dispatchInput = { workingCopyId, messageId: retryMessageId, ideId: 'orca', targetRef: state.targetRef };
    state.fail = true;
    expect((await request(route, dispatchInput)).status).toBe(200);
    const assertDelivery = async (attempt: number, status: string) => {
      const receipts = JSON.parse(await readFile(path.join(stateDir, 'dispatch-receipts.json'), 'utf8'));
      expect(receipts[retryId]).toMatchObject({ targetId: 'orca', recipient: 'term_fixture', attempt, status });
    };
    await vi.waitFor(() => assertDelivery(1, 'failed'));
    state.fail = false;
    state.targetRef = 'term_replacement';
    expect((await request(route, { ...dispatchInput, targetRef: state.targetRef, retry: true })).status).toBe(200);
    await vi.waitFor(() => assertDelivery(2, 'failed'));
    expect(state.sent).toHaveLength(2);
    state.targetRef = 'term_fixture';
    expect((await request(route, { workingCopyId, messageId: retryMessageId, ideId: 'webhook', retry: true })).status).toBe(200);
    await vi.waitFor(() => assertDelivery(3, 'delivered'));
    expect(state.sent).toHaveLength(3);
  } finally { finish(); await service.close(); await rm(root, { recursive: true, force: true }); }
});

test.each(['address', 'orcaSessionId'])('discovers an open Orca 1.4.281 chat through %s', async field => {
  const uuid = 'a4f3f75e-d8ca-4a62-8078-cfe4244159d1';
  const address = 'orca_session_id:' + uuid;
  const worktreeId = 'worktree-fixture';
  const paneKey = 'chat-tab:chat-leaf';
  const tab = { browserPageId: 'browser-page', worktreeId, url: origin, active: true };
  const run = vi.fn(async ([resource, action, target]: string[]) => {
    if (resource === 'tab' && action === 'current') return { tab };
    if (resource === 'tab' && action === 'list') return { tabs: [tab] };
    if (resource === 'worktree') return { worktrees: [{
      worktreeId, isActive: true, displayName: 'Desktop', agents: [{
        paneKey, displayName: null, conversationName: 'Example workspace', state: 'working',
        ...(field === 'address' ? { address, orcaSessionId: uuid } : { orcaSessionId: uuid }),
      }],
    }] };
    if (resource === 'terminal') return { visualLayouts: [], terminals: [] };
    if (resource === 'agent' && target === address) return { orcaSessionId: uuid, kind: 'chat',
      places: [{ orcaSessionId: uuid, kind: 'chat', state: 'working', worktreeId, paneKey }] };
    throw new Error('Unexpected command');
  });
  const targets = await discoverOrca(run, origin, electron);
  expect(targets).toMatchObject([{ currentAgent: { targetRef: address, agentName: 'Example workspace' } }]);
  expect(run).toHaveBeenCalledWith(['agent', 'show', address, '--json']);
});

test('Linux resolves the AppImage shim even with an empty service path', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'design-orca-home-'));
  try {
    const directory = path.join(home, '.config', 'orca', 'linux-orca-cli-shim');
    await mkdir(directory, { recursive: true });
    const executable = path.join(directory, 'orca');
    await writeFile(executable, '', { mode: 0o700 });
    expect(await resolveOrcaCli('linux', { HOME: home, PATH: '' })).toBe(executable);
    expect(await resolveOrcaCli('linux', { HOME: home, ORCA_CLI_COMMAND: '/usr/bin/orca' })).toBeUndefined();
  } finally { await rm(home, { recursive: true, force: true }); }
});
