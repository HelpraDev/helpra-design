import { mkdtemp, mkdir, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { expect, test, vi } from 'vitest';
import { DesignError } from '../../src/contracts/common.js';
import { createDemoProject } from '../../src/project/index.js';
import { ProjectWorkspace } from '../../src/project/workspace.js';
import { createRendererService } from '../../src/render/index.js';
import { createReviewService } from '../../src/review/index.js';
import { createService } from '../../src/service/index.js';
import { AgentDispatchService } from '../../src/service/agent/dispatch.js';
import { LegacyChannels, bridgeRegistrationSchema, hostConnector } from '../../src/service/agent/legacy-channels.js';
import { OrcaProvider } from '../../src/service/agent/orca-provider.js';
import { ProviderRegistry } from '../../src/service/agent/providers.js';
import { discoverOrca, orcaCommand, resolveOrcaCli, sendToOrca, type OrcaCommand } from '../../src/service/agent/orca.js';
import { commentDispatchId, deliverWebhook } from '../../src/service/agent/payload.js';
import * as agentPayload from '../../src/service/agent/payload.js';
import { DispatchReceipts } from '../../src/service/agent/receipts.js';
import { commentEvents, forwardBridgeEvent, runOrcaBridge } from '../../src/service/agent/orca-bridge.js';
import { runLocalBridge } from '../../src/service/agent/local-bridge.js';
import type { Thread } from '../../src/contracts/review.js';
import type { AgentCommentDispatchPayload } from '../../src/embed/index.js';
import { fakeOrca, hangOrcaOnce } from '../fixtures/orca.js';
import { multiOrcaFixture } from '../fixtures/multi-orca.js';
import { agentFixture, jsonData } from './agent-harness.js';
import { agentDeliveryReceiptSchema } from '../../src/contracts/agent-delivery.js';
import { orcaDiscoveryServerTimeoutMs } from '../../src/shared/orca-discovery-budget.js';
import { z } from 'zod';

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

async function processExited(pid: number): Promise<boolean> {
  try { process.kill(pid, 0); } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return true;
    throw error;
  }
  if (process.platform !== 'linux') return false;
  try {
    const stat = await readFile('/proc/' + pid + '/stat', 'utf8');
    // The process name can contain spaces or parentheses.
    return stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z ');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return true;
    throw error;
  }
}

async function stopFixtureProcess(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || await processExited(pid)) return;
  try { process.kill(pid, 'SIGKILL'); } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
  }
}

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
    'ORCA_TERMINAL_HANDLE',
  ];
  const routing = { ORCA_CLI_COMMAND: 'fixture-orca', ORCA_ENVIRONMENT: 'fixture-environment', PATH: path.dirname(process.execPath) };
  const keys = [...sessionKeys, ...Object.keys(routing)];
  try {
    for (const key of sessionKeys) vi.stubEnv(key, 'fixture-session');
    for (const [key, value] of Object.entries(routing)) vi.stubEnv(key, value);
    const run = orcaCommand(process.execPath);
    const output = await run(['-e', `
      const keys = ${JSON.stringify(keys)};
      const routing = Object.fromEntries(keys.map(key => [key, process.env[key]]));
      console.log(JSON.stringify({ ok: true, result: { routing, pid: process.pid } }));
    `], undefined, 'discovery');
    const result = z.object({ routing: z.record(z.string(), z.string()), pid: z.number().int().positive() }).parse(output);
    expect(result.routing).toEqual(routing);
    expect(() => process.kill(result.pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    if (process.platform !== 'win32') {
      expect(() => process.kill(-result.pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    }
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
  expect(await discoverOrca(spy, state.origin, electron)).toMatchObject([{ currentAgent: { targetRef: state.targetRef } }]);
  state.activePane = 'none';
  state.agentOpen = false;
  expect(await discoverOrca(spy, state.origin, electron)).toEqual([]);
  state.chatOpen = true;
  expect(await discoverOrca(spy, state.origin, electron)).toMatchObject([
    { ideId: 'orca', currentAgent: { targetRef: 'orca_session_id:fixture' } },
  ]);
  state.chatOpen = false;
  state.agentOpen = true;
  state.activePane = 'agent';
  expect(await discoverOrca(spy, state.origin.replace('localhost', '127.0.0.1'), electron)).toMatchObject([
    { ideId: 'orca', hasOpenAgent: true, currentAgent: { targetRef: state.targetRef } },
  ]);
});

test('Orca shares discovery across requests after the cache TTL and only caches a live result', async () => {
  const { run, state } = fakeOrca();
  const channels = new LegacyChannels();
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const command = vi.fn(async (args: string[]) => { await gate; return run(args); });
  const provider = new OrcaProvider({ remote: false, stateDir: '', sessionsDir: '', channels, run: command });
  vi.useFakeTimers();
  try {
    const first = provider.inspect(state.origin, electron, false).then(({ targets }) => targets);
    await vi.advanceTimersByTimeAsync(3200);
    expect(command).toHaveBeenCalledOnce();
    const repeated = provider.inspect(state.origin, electron, false).then(({ targets }) => targets);
    const fresh = provider.inspect(state.origin, electron, true).then(({ targets }) => targets);
    release();
    const targets = await first;
    expect(targets).toHaveLength(1);
    await expect(Promise.all([repeated, fresh])).resolves.toEqual([targets, targets]);
    expect(state.discoveryReads).toBe(1);

    await vi.advanceTimersByTimeAsync(2900);
    await expect(provider.inspect(state.origin, electron, false).then(({ targets }) => targets)).resolves.toEqual(targets);
    expect(state.discoveryReads).toBe(1);

    state.active = false;
    await expect(provider.inspect(state.origin, electron, true).then(({ targets }) => targets)).resolves.toEqual([]);
    state.active = true;
    await expect(provider.inspect(state.origin, electron, false).then(({ targets }) => targets)).resolves.toEqual(targets);
    expect(state.discoveryReads).toBe(3);
  } finally { release(); vi.useRealTimers(); }
});

test('discovery kills a SIGTERM-ignoring Orca process group and immediately retries', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'design-orca-timeout-'));
  const orca = fakeOrca();
  const hung = hangOrcaOnce(directory, orca.run);
  const app = await agentFixture({ orcaCommand: hung.run }, { DESIGN_T3_ENABLED: '0' });
  const limit = new AbortController();
  let reaped = false;
  try {
    orca.state.origin = app.control();
    orca.state.workingCopyId = app.workingCopyId;
    const headers = { 'User-Agent': electron };
    const first = await Promise.race([app.targets(headers), delay(7000, undefined, { signal: limit.signal })]);
    expect(first?.targets).toEqual([]);
    const [pid, holder] = await hung.pids();
    if (!pid || !holder) throw new Error('The CLI fixture did not record both PIDs');
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' })));
    reaped = true;
    if (process.platform !== 'win32') {
      await vi.waitFor(async () => expect(await processExited(holder)).toBe(true));
    }
    const recovered = await Promise.race([app.targets(headers), delay(4000, undefined, { signal: limit.signal })]);
    expect(recovered?.targets).toContainEqual(expect.objectContaining({ providerId: 'orca', targetRef: orca.state.targetRef }));
    expect(orca.state.discoveryReads).toBe(2);
  } finally {
    limit.abort();
    try { await hung.stop({ reaped }); }
    finally {
      await app.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
}, 15_000);

test.skipIf(process.platform === 'win32')('successful Orca discovery terminates a helper with closed stdio', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'design-orca-success-'));
  const pidFile = path.join(directory, 'pid');
  const { run, state } = fakeOrca();
  const cli = orcaCommand(process.execPath);
  let holder: number | undefined;
  try {
    const targets = await discoverOrca(async (args, ...options) => {
      const result = await run(args);
      if (args[0] !== 'worktree') return result;
      return cli(['-e', `
        const helper = require('node:child_process').spawn(process.execPath,
          ['-e', 'setTimeout(() => {}, 12_000)'], { stdio: 'ignore' });
        require('node:fs').writeFileSync(process.argv[1], String(helper.pid));
        helper.unref();
        process.stdout.write(process.argv[2]);
      `, pidFile, JSON.stringify({ ok: true, result })], ...options);
    }, state.origin, electron);
    const recorded = Number(await readFile(pidFile, 'utf8'));
    if (!Number.isSafeInteger(recorded) || recorded <= 0) throw new Error('Missing helper PID');
    holder = recorded;
    expect(targets).toMatchObject([{ currentAgent: { targetRef: state.targetRef } }]);
    await vi.waitFor(async () => expect(await processExited(recorded)).toBe(true));
  } finally {
    try { await stopFixtureProcess(holder ?? Number(await readFile(pidFile, 'utf8').catch(() => ''))); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
});

test('cancelling a running Orca CLI settles the command and reaps its PID', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'design-orca-cancel-'));
  const pidFile = path.join(directory, 'pid');
  const controller = new AbortController();
  const result = orcaCommand(process.execPath)(['-e', `
    process.on('SIGTERM', () => {});
    require('node:fs').writeFileSync(process.argv[1], String(process.pid));
    setTimeout(() => {}, 6000);
  `, pidFile], controller.signal, 'discovery').catch((error: unknown) => error);
  try {
    const pid = await vi.waitFor(async () => {
      const value = Number(await readFile(pidFile, 'utf8'));
      expect(value).toBeGreaterThan(0);
      return value;
    });
    controller.abort();
    await expect(result).resolves.toMatchObject({ message: 'Orca CLI cancelled' });
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' })));
  } finally {
    controller.abort();
    await result;
    await rm(directory, { recursive: true, force: true });
  }
});

test('a timed-out Orca discovery cannot clear or cache over its same-origin replacement', async () => {
  const { run, state } = fakeOrca();
  let releaseOld = () => {};
  let releaseNew = () => {};
  const old = new Promise<void>(resolve => { releaseOld = resolve; });
  const replacement = new Promise<void>(resolve => { releaseNew = resolve; });
  const signals: Array<AbortSignal | undefined> = [];
  let searches = 0;
  const command = vi.fn(async (args: string[], signal?: AbortSignal) => {
    if (args[0] === 'worktree') {
      signals.push(signal);
      const search = ++searches;
      if (search === 1) await old;
      if (search === 2) await replacement;
    }
    return run(args);
  });
  const provider = new OrcaProvider({
    remote: false, stateDir: '', sessionsDir: '', channels: new LegacyChannels(), run: command,
  });
  const read = () => provider.inspect(state.origin, electron, false).then(({ targets }) => targets);
  vi.useFakeTimers();
  try {
    const timedOut = Promise.all([read(), read()]);
    await vi.advanceTimersByTimeAsync(orcaDiscoveryServerTimeoutMs);
    await expect(timedOut).resolves.toEqual([[], []]);
    expect(searches).toBe(1);
    expect(signals[0]?.aborted).toBe(true);

    const retry = read();
    await vi.advanceTimersByTimeAsync(0);
    expect(searches).toBe(2);
    releaseOld();
    await vi.advanceTimersByTimeAsync(0);
    expect(command.mock.calls.map(([args]) => args[0])).toEqual(['worktree', 'worktree']);
    const joined = read();
    await vi.advanceTimersByTimeAsync(0);
    expect(searches).toBe(2);
    releaseNew();
    const result = await retry;
    expect(result).toHaveLength(1);
    await expect(joined).resolves.toEqual(result);
    await expect(read()).resolves.toEqual(result);
    expect(searches).toBe(2);
  } finally { releaseOld(); releaseNew(); vi.useRealTimers(); }
});

test('Orca probes eligible chat sessions in the same discovery step', async () => {
  const { run, state } = fakeOrca();
  const panes = ['active', 'closed'];
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const probes: string[] = [];
  const discovery = discoverOrca(async args => {
    if (args[0] === 'worktree') return { worktrees: [{ worktreeId: 'worktree-fixture', isActive: true,
      agents: panes.map(pane => ({ address: 'orca_session_id:' + pane, paneKey: 'tab:' + pane })),
    }] };
    if (args[0] === 'terminal') return { terminals: [] };
    if (args[0] !== 'agent') return run(args);
    const pane = args[2]?.split(':')[1] ?? '';
    probes.push(pane);
    await gate;
    return { places: pane === 'active' ? [{ worktreeId: 'worktree-fixture', kind: 'chat', paneKey: 'tab:active' }] : [] };
  }, state.origin, electron);
  try {
    await expect.poll(() => probes, { timeout: 1000 }).toEqual(panes);
  } finally { release(); await discovery; }
  await expect(discovery).resolves.toMatchObject([{ currentAgent: { targetRef: 'orca_session_id:active' } }]);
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
  const channels = new LegacyChannels(configured ? { url, secret: randomUUID() } : undefined);
  const orcaProvider = new OrcaProvider({ remote: true, stateDir, channels, run: orca, sessionsDir: path.join(stateDir, 'ui-sessions') });
  const service = new AgentDispatchService({
    workspace, renderer, review, orca: orcaProvider, origin: () => origin, channels,
    registry: new ProviderRegistry([orcaProvider, hostConnector(orcaProvider), channels.webhookConnector()]),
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
      const options = { directory: root, origin, targetRef: state.targetRef, run, expectedIdentity: { orcaStandalone: 'bridge' } as const };
      expect(await forwardBridgeEvent(event, { ...options, targetRef: 'term_other' })).toEqual({ delivered: false });
      expect(await forwardBridgeEvent(event, options)).toEqual({ delivered: true, messageId: 'mail-fixture' });
      expect(await forwardBridgeEvent(event, options)).toEqual({ delivered: true, messageId: 'mail-fixture' });
    }
    expect(state.sent).toHaveLength(1);
    expect(state.sent[0]).toContain(payload.deepLink);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test.each(['without session metadata', 'with session metadata', 'visible only in the layout'])(
  'orca-bridge registers the focused terminal and acknowledges SSE when an inactive terminal is %s', async background => {
  const directory = await mkdtemp(path.join(tmpdir(), 'design-orca-bridge-'));
  const { state, run, sent } = multiOrcaFixture('terminal');
  state.origin = origin;
  state.backgroundTerminalSession = background !== 'without session metadata';
  state.backgroundLayoutOnly = background === 'visible only in the layout';
  const targetRef = 'term_designer';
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
      const legacyRegistration = z.strictObject({ bridgeId: z.uuid(), agentName: z.string(), targetRef: z.string(), botChat: z.unknown().optional() });
      if (!legacyRegistration.safeParse(input).success) return new Response(null, { status: 400 });
      return new Response('event: comment\ndata: ' + JSON.stringify({ attempt: 1, payload: { ...payload, targetAgentId: targetRef } }) + '\n\n', {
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
    expect((await discoverOrca(run, origin, electron)).map(item => item.currentAgent.targetRef))
      .toEqual(state.backgroundLayoutOnly ? [targetRef] : [targetRef, 'term_reviewer']);
    await runOrcaBridge({ directory, origin, token, signal: controller.signal, command: run, request });
    expect(registration).toEqual({ targetRef, bridgeId: expect.any(String), agentName: 'Designer' });
    expect(acknowledgement).toMatchObject({ attempt: 1, delivered: true, messageId: 'fixture-mail-1' });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.args).toContain(targetRef);
  } finally { clearTimeout(deadline); await rm(directory, { recursive: true, force: true }); }
});

test('orca-bridge registers a verified standalone session with explicit provenance', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'design-orca-bridge-session-'));
  const controller = new AbortController();
  const targetRef = 'orca_session_id:Standalone';
  const worktreeId = 'studio';
  const paneKey = 'chat:leaf';
  let registration: unknown;
  const command: OrcaCommand = async ([resource]) => {
    if (resource === 'worktree') return { worktrees: [{ worktreeId, isActive: true, agents: [{ paneKey, address: targetRef }] }] };
    if (resource === 'tab') return { tabs: [{ worktreeId, active: true, loaded: true, url: origin + '/' }] };
    if (resource === 'terminal') return { terminals: [] };
    if (resource === 'agent') return { kind: 'chat', places: [{ kind: 'chat', worktreeId, paneKey, state: 'idle' }] };
    throw new Error('Unexpected command');
  };
  try {
    await runOrcaBridge({ directory, origin, token: randomUUID(), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]),
      command, request: async (_resource, init) => {
        registration = JSON.parse(String(init?.body));
        controller.abort();
        return new Response('', { headers: { 'Content-Type': 'text/event-stream' } });
      } });
    expect(registration).toMatchObject({ targetRef, standalone: true });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('legacy bridge requires a unique recipient at registration, renewal and forwarding', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'design-orca-split-bridge-'));
  const { state, run } = fakeOrca();
  state.origin = origin;
  const controller = new AbortController();
  const starts: boolean[] = [];
  let split = true;
  let observedSplit!: () => void;
  const checkedSplit = new Promise<void>(resolve => { observedSplit = resolve; });
  let registered!: () => void;
  const registration = new Promise<void>(resolve => { registered = resolve; });
  let disconnected!: () => void;
  const renewal = new Promise<void>(resolve => { disconnected = resolve; });
  const command = async (args: string[]) => {
    if (split && args[0] === 'worktree') return { worktrees: [{ worktreeId: 'worktree-fixture', isActive: true, agents: [
      { paneKey: 'tab-fixture:pane-fixture', displayName: 'Designer' },
      { paneKey: 'reviewer:leaf', displayName: 'Reviewer', address: 'orca_session_id:Reviewer' },
    ] }] };
    if (split && args[0] === 'terminal') observedSplit();
    if (split && args[0] === 'agent' && args[2] === 'orca_session_id:Reviewer') {
      return { kind: 'chat', places: [{ worktreeId: 'worktree-fixture', paneKey: 'reviewer:leaf', kind: 'chat', state: 'idle' }] };
    }
    return run(args);
  };
  const request: typeof fetch = async (_resource, init) => {
    starts.push(split);
    registered();
    return new Response(new ReadableStream({ start(stream) {
      init?.signal?.addEventListener('abort', () => { stream.close(); disconnected(); }, { once: true });
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
  };
  const bridge = runOrcaBridge({ directory, origin, token: randomUUID(), signal: controller.signal, command, request });
  try {
    await checkedSplit;
    const event = { attempt: 1, payload: agentPayload.dispatchPayloadSchema.parse(payload) };
    const outcome = await forwardBridgeEvent(event, {
      directory, origin, targetRef: state.targetRef, run: command, expectedIdentity: { orcaStandalone: 'bridge' },
    });
    expect(outcome).toEqual({ delivered: false });
    expect(state.sent).toEqual([]);
    expect(starts).toEqual([]);
    split = false;
    await registration;
    expect(starts).toEqual([false]);
    split = true;
    await renewal;
  } finally {
    controller.abort();
    await bridge;
    await rm(directory, { recursive: true, force: true });
  }
}, 10_000);

test('legacy SSE skips ambiguous topology before roster lookups and preserves a verified bot route through the receipt', async () => {
  const fx = await agentFixture({}, { DESIGN_T3_ENABLED: '0' });
  const channels = new LegacyChannels();
  const orca = new OrcaProvider({ remote: true, stateDir: fx.stateDir, channels, sessionsDir: path.join(fx.stateDir, 'ui-sessions') });
  const renderer = createRendererService({ workspace: fx.workspace, stateDir: fx.stateDir });
  const review = createReviewService(fx.workspace, { evidence: {
    getRender: vi.fn(), inspectDom: vi.fn(), getCapture: vi.fn(), getValidation: vi.fn(), readResource: vi.fn(),
  } });
  const service = new AgentDispatchService({ workspace: fx.workspace, renderer, review, origin: () => origin, orca, channels,
    registry: new ProviderRegistry([orca]) });
  const stateDir = path.join(fx.root, 'bridge');
  await mkdir(stateDir);
  const botChat = { bot: 'Design studio', chatId: 'design-home' };
  const extraBot = { bot: 'Research studio', chatId: 'research-home' };
  const desktop = [botChat, extraBot].map(item => ({ worktreeId: 'workspace-' + item.chatId, bot: item.bot, botHome: true,
    isActive: true, agents: [{ address: 'orca_session_id:' + item.chatId, paneKey: item.chatId + ':leaf' }] }));
  const targetRef = 'orca_session_id:' + botChat.chatId;
  let ambiguous = true;
  const rosterReads: string[][] = [];
  const sends: string[][] = [];
  const command: OrcaCommand = async args => {
    const current = ambiguous ? desktop : desktop.slice(0, 1);
    if (args[0] === 'worktree') return { worktrees: current };
    if (args[0] === 'tab') return { tabs: current.map(item => ({ worktreeId: item.worktreeId, active: true, loaded: true, url: origin + '/' })) };
    if (args[0] === 'terminal') return { terminals: [] };
    if (args[0] === 'bot') {
      rosterReads.push(args);
      return { bot: botChat.bot, chats: [{ id: botChat.chatId, title: 'Home', home: true, closed: false }] };
    }
    if (args[0] === 'orchestration') {
      sends.push(args);
      return { messageId: 'fixture-bot-mail' };
    }
    throw new Error('Unexpected CLI command ' + args[0]);
  };
  const controller = new AbortController();
  const socket = new Socket();
  const serverResponse = new ServerResponse(new IncomingMessage(socket));
  const receipts = new DispatchReceipts(fx.stateDir);
  const browser = { session: fx.session, origin, userAgent: electron, hostEnabled: false };
  try {
    expect(await discoverOrca(command, origin, electron, { legacyBridge: true })).toEqual([]);
    const event = { attempt: 1, payload: agentPayload.dispatchPayloadSchema.parse({ ...payload, targetAgentId: targetRef }) };
    expect(await forwardBridgeEvent(event,
      { origin, directory: stateDir, targetRef, run: command, expectedIdentity: { orcaBotChat: botChat } })).toEqual({ delivered: false });
    expect(rosterReads).toEqual([]);

    ambiguous = false;
    const saved = await fx.comment('Bridge the selected bot chat');
    const build = vi.spyOn(agentPayload, 'commentPayload').mockImplementation(async (_workspace, _review, _renderer, _origin, receipt, _thread, host) => ({
      ...payload, host, dispatchId: receipt.dispatchId, targetAgentId: receipt.recipient,
    }));
    const request: typeof fetch = async (resource, init) => {
      const input: unknown = JSON.parse(String(init?.body));
      if (String(resource) === origin + '/api/orca-bridge/events') {
        const registration = bridgeRegistrationSchema.parse(input);
        expect(registration).toMatchObject({ targetRef, botChat });
        return new Response(new ReadableStream<Uint8Array>({ start(stream) {
          init?.signal?.addEventListener('abort', () => stream.error(init.signal?.reason), { once: true });
          vi.spyOn(serverResponse, 'write').mockImplementation(chunk => {
            stream.enqueue(new TextEncoder().encode(String(chunk)));
            return true;
          });
          service.registerBridge(registration, serverResponse);
          const destination = { providerId: 'orca' as const, instanceId: 'orca-' + registration.bridgeId, targetRef };
          void service.dispatchV2(saved.thread.id, { ...saved.input, destination }, browser).catch(error => stream.error(error));
        } }), { headers: { 'Content-Type': 'text/event-stream' } });
      }
      const result = z.object({ bridgeId: z.uuid(), attempt: z.number(), delivered: z.boolean(), messageId: z.string() }).parse(input);
      const dispatchId = String(resource).split('/').at(-2);
      if (!dispatchId) throw new Error('Missing dispatch ID');
      expect((await receipts.read())[dispatchId]?.connector?.identity).toEqual({ orcaBotChat: botChat });
      expect(result.delivered).toBe(true);
      await service.acknowledge(dispatchId, result, undefined, result.bridgeId);
      controller.abort();
      return new Response(null, { status: 200 });
    };
    try {
      await runOrcaBridge({ directory: stateDir, origin, token: randomUUID(),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]), command, request });
    } finally {
      build.mockRestore();
    }
    const [receipt] = Object.values(await receipts.read());
    expect(receipt).toMatchObject({ status: 'delivered', connector: { identity: { orcaBotChat: botChat } } });
    expect(rosterReads).toEqual(Array.from({ length: 2 }, () => ['bot', 'chats', '--bot', botChat.bot, '--json']));
    expect(sends.map(args => args.slice(4, 8))).toEqual([['--to', 'bot:' + botChat.bot, '--chat', botChat.chatId]]);
  } finally {
    controller.abort();
    service.close();
    serverResponse.emit('close');
    socket.destroy();
    await service.drain();
    await renderer.close();
    await fx.close();
  }
}, 15_000);

test.each(['missing bot tuple', 'unproven first attempt', 'unproven standalone retry', 'conflicting bot tuple',
  'verified standalone', 'legacy metadata-free session', 'legacy receipt after upgrade', 'legacy terminal'] as const)(
  'SSE replay checks the stored proof before claim for %s', async mode => {
  const fx = await agentFixture({}, { DESIGN_T3_ENABLED: '0' });
  const channels = new LegacyChannels();
  const orca = new OrcaProvider({ remote: true, stateDir: fx.stateDir, channels, sessionsDir: path.join(fx.stateDir, 'ui-sessions') });
  const renderer = createRendererService({ workspace: fx.workspace, stateDir: fx.stateDir });
  const review = createReviewService(fx.workspace, { evidence: {
    getRender: vi.fn(), inspectDom: vi.fn(), getCapture: vi.fn(), getValidation: vi.fn(), readResource: vi.fn(),
  } });
  const service = new AgentDispatchService({ workspace: fx.workspace, renderer, review, origin: () => origin, orca, channels,
    registry: new ProviderRegistry([orca]) });
  const socket = new Socket();
  const response = new ServerResponse(new IncomingMessage(socket));
  const write = vi.spyOn(response, 'write');
  const receipts = new DispatchReceipts(fx.stateDir);
  const bridgeId = randomUUID();
  const botChat = { bot: 'Design studio', chatId: 'old-chat' };
  const terminal = mode === 'legacy terminal';
  const targetRef = terminal ? 'term_legacy_fixture' : 'orca_session_id:' + botChat.chatId;
  const targetId = 'orca-' + bridgeId;
  let resumeResolution = () => {};
  const disconnected = new Promise<void>(resolve => { resumeResolution = resolve; });
  const standalone = mode === 'verified standalone';
  const metadataFree = mode === 'legacy metadata-free session';
  const upgraded = mode === 'legacy receipt after upgrade';
  try {
    const seed = async (started: boolean) => {
      const saved = await fx.comment('Queued under the older bridge protocol');
      const dispatchId = commentDispatchId(fx.workingCopyId, saved.thread.id, saved.input.messageId);
      await receipts.change(dispatchId, () => ({
        dispatchId, workingCopyId: fx.workingCopyId, threadId: saved.thread.id, messageId: saved.input.messageId,
        targetId, targetName: 'Orca', recipient: targetRef, attempt: mode === 'unproven standalone retry' ? 2 : 1, started, status: 'queued',
        updatedAt: new Date().toISOString(), owner: 'older-bridge',
        ...(standalone ? { orcaRecipientProof: 'bridge-standalone' } : terminal || metadataFree || upgraded ? { orcaRecipientProof: 'standalone' } : {}),
        ...(mode === 'conflicting bot tuple' ? { orcaBotChat: botChat } : {}),
        connector: { version: 2, key: { providerId: 'orca', instanceId: targetId, targetRef },
          ...(mode === 'conflicting bot tuple' ? { identity: { orcaBotChat: { ...botChat, bot: 'Different studio' } } } : {}),
          label: 'Old chat', threadVersion: saved.thread.threadVersion, delivery: { phase: started ? 'sending' : 'preparing' } },
      }));
      return dispatchId;
    };
    let unstarted: string;
    if (mode === 'unproven first attempt') {
      const resolve = orca.resolveTarget.bind(orca);
      vi.spyOn(orca, 'resolveTarget').mockImplementation(async (...args) => {
        await disconnected;
        return resolve(...args);
      });
      const browser = { session: randomUUID(), origin, userAgent: electron, hostEnabled: false };
      const connection = new ServerResponse(new IncomingMessage(socket));
      channels.register({ bridgeId, agentName: 'Original bot', targetRef, botChat }, connection);
      const destination = { providerId: 'orca', instanceId: targetId, targetRef } as const;
      expect((await orca.inspect(origin, electron)).targets).toContainEqual(expect.objectContaining({
        ideId: targetId, currentAgent: { targetRef, agentName: 'Original bot' }, botChat: { ...botChat, home: false },
      }));
      connection.emit('close');
      const saved = await fx.comment('Reserve the advertised bot while the bridge is disconnected');
      const { dispatch } = await service.dispatchV2(saved.thread.id,
        { ...saved.input, destination }, browser);
      unstarted = dispatch.dispatchId;
      expect((await receipts.read())[unstarted]).toMatchObject({
        attempt: 1, orcaRecipientProof: 'unproven', status: 'queued', started: false,
      });
    } else unstarted = await seed(false);
    const started = await seed(true);
    const registration = service.registerBridge({ bridgeId, agentName: 'Old chat', targetRef,
      ...(standalone || upgraded ? { standalone: true } : terminal || metadataFree || mode.startsWith('unproven') ? {} : { botChat }) }, response);
    if (metadataFree || mode.startsWith('unproven')) {
      await expect(registration).rejects.toMatchObject({ code: 'invalid_input' });
    }
    const events = () => write.mock.calls.map(([chunk]) => String(chunk)).filter(chunk => chunk.startsWith('event: comment'));
    const destination = { providerId: 'orca', instanceId: targetId, targetRef } as const;
    const browser = { session: randomUUID(), origin, userAgent: electron, hostEnabled: false };
    if (standalone || terminal) {
      await vi.waitFor(() => expect(events()).toHaveLength(2));
      expect((await receipts.read())[unstarted]).toMatchObject({ attempt: 1, started: true, status: 'queued' });
      expect((await orca.inspect(origin, electron)).targets).toMatchObject([{ ideId: targetId, standalone: true }]);
      const saved = await fx.comment('Use the freshly proven standalone bridge');
      const { dispatch } = await service.dispatchV2(saved.thread.id, { ...saved.input, destination }, browser);
      await vi.waitFor(async () => expect((await receipts.read())[dispatch.dispatchId]).toMatchObject({
        started: true, orcaRecipientProof: 'bridge-standalone',
      }));
      await vi.waitFor(() => expect(events()).toHaveLength(3));
      return;
    }
    await vi.waitFor(async () => expect((await receipts.read())[started]?.status).toBe('failed'));
    const recorded = await receipts.read();
    expect(recorded[unstarted]).toMatchObject({ started: false, status: 'failed', connector: {
      delivery: { phase: 'settled', status: 'failed', code: 'target_unavailable', retryable: true },
    } });
    expect(recorded[started]).toMatchObject({ started: true, status: 'failed', connector: {
      delivery: { phase: 'settled', status: 'unknown', code: 'delivery_unknown', retryable: false },
    } });
    if (metadataFree) {
      expect((await orca.inspect(origin, electron)).targets).toEqual([]);
      expect(channels.bridgeIdentity(targetId, targetRef)).toBeUndefined();
      await expect(orca.resolveTarget(destination, { ...browser, workingCopyId: fx.workingCopyId, root: fx.stateDir }))
        .rejects.toMatchObject({ code: 'target_unavailable' });
      const saved = await fx.comment('Reject the old bridge that cannot prove its session identity');
      const { dispatch } = await service.dispatchV2(saved.thread.id, { ...saved.input, destination }, browser);
      await vi.waitFor(async () => expect((await receipts.read())[dispatch.dispatchId]).toMatchObject({
        started: false, orcaRecipientProof: 'unproven', status: 'failed',
      }));
    }
    expect(events()).toEqual([]);
  } finally {
    resumeResolution();
    service.close();
    response.emit('close');
    socket.destroy();
    await service.drain();
    await renderer.close();
    await fx.close();
  }
}, 15_000);

test.each(['stream renewal', 'shutdown'])('Orca event preflight overlapping %s preserves delivery', async interruption => {
  const directory = await mkdtemp(path.join(tmpdir(), 'design-orca-bridge-preflight-'));
  const { state, run } = fakeOrca();
  state.origin = origin;
  const token = randomUUID();
  const stop = new AbortController();
  const acknowledgements: unknown[] = [];
  const event = new TextEncoder().encode('event: comment\ndata: ' + JSON.stringify({ attempt: 1, payload }) + '\n\n');
  let streamSignal: AbortSignal | undefined;
  let reads = 0;
  let releasePreflight = () => {};
  const preflight = new Promise<void>(resolve => { releasePreflight = resolve; });
  const command = async (args: string[], signal?: AbortSignal) => {
    if (args[0] === 'worktree') {
      const read = ++reads;
      if (read === 2) {
        await Promise.race([preflight, delay(2000, undefined, { signal, ref: false })]);
        signal?.throwIfAborted();
      }
      if (interruption === 'stream renewal' && read === 3) return { worktrees: [] };
    }
    return run(args);
  };
  const connect = (shutdown: AbortController) => {
    const limit = setTimeout(() => shutdown.abort(), 2500);
    const request: typeof fetch = async (resource, init) => {
      if (String(resource) === origin + '/api/orca-bridge/events') {
        const signal = init?.signal ?? undefined;
        streamSignal = signal;
        const body = new ReadableStream<Uint8Array>({
          start(stream) {
            stream.enqueue(event);
            signal?.addEventListener('abort', () => stream.error(signal.reason), { once: true });
          },
        });
        return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
      }
      expect(String(resource)).toBe(origin + '/api/orca-bridge/' + id + '/result');
      acknowledgements.push(JSON.parse(String(init?.body)));
      shutdown.abort();
      return new Response(null, { status: 200 });
    };
    return runOrcaBridge({ directory, origin, token, signal: shutdown.signal, command, request })
      .finally(() => clearTimeout(limit));
  };

  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const finished = connect(stop).then(() => true, (error: unknown) => error);
  try {
    await vi.waitFor(() => expect(reads).toBe(2));
    if (interruption === 'stream renewal') {
      await vi.advanceTimersByTimeAsync(4000);
      expect(streamSignal?.aborted).toBe(true);
      expect(acknowledgements).toEqual([]);
      releasePreflight();
    } else stop.abort();
    expect(await finished).toBe(true);
    if (interruption === 'shutdown') {
      expect(acknowledgements).toEqual([]);
      expect(state.sent).toHaveLength(0);
      await connect(new AbortController());
    }
    expect(acknowledgements).toEqual([expect.objectContaining({ delivered: true, messageId: 'mail-fixture' })]);
    expect(state.sent).toHaveLength(1);
  } finally {
    stop.abort();
    releasePreflight();
    await finished;
    vi.useRealTimers();
    await rm(directory, { recursive: true, force: true });
  }
});

test.each(['worktree', 'terminal'] as const)('legacy SSE withholds the sole terminal when the %s snapshot is incomplete', async resource => {
  const { run, state } = fakeOrca();
  state.origin = origin;
  const partial: OrcaCommand = async args => {
    const snapshot = z.record(z.string(), z.unknown()).parse(await run(args));
    return args[0] === resource ? { ...snapshot, truncated: true } : snapshot;
  };
  const lookup = { legacyBridge: true, bridgeTargetRef: state.targetRef };
  expect(await discoverOrca(run, origin, electron, lookup)).toMatchObject([{ currentAgent: { targetRef: state.targetRef } }]);
  expect(await discoverOrca(partial, origin, electron, lookup)).toEqual([]);
});

test('a local bridge enables Orca discovery for a regular browser until it stops', async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'design-local-bridge-'));
  const { run, state } = fakeOrca();
  const service = await createService({ stateDir, orcaCommand: run });
  const controller = new AbortController();
  const detector = () => fetch(service.controlOrigin + '/api/agent-targets').then(response => response.json());
  try {
    state.origin = service.controlOrigin;
    expect(await detector()).toMatchObject({ data: { status: 'none' } });
    const bridge = runLocalBridge(stateDir, service.controlOrigin, controller.signal);
    try { await vi.waitFor(async () => expect(await detector()).toMatchObject({ data: { status: 'detected' } })); }
    finally { controller.abort(); await bridge; }
    expect(await detector()).toMatchObject({ data: { status: 'none' } });
  } finally {
    await service.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('aborting the Orca bridge stops the running discovery group before the fallback query', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'design-orca-bridge-abort-'));
  const { run, state } = fakeOrca();
  state.origin = origin;
  const hung = hangOrcaOnce(directory, run, 'tab');
  const command = vi.fn(hung.run);
  const request = vi.fn<typeof fetch>();
  const stop = new AbortController();
  const limit = new AbortController();
  const finished = runOrcaBridge({
    directory, origin, token: randomUUID(), signal: stop.signal, command, request,
  }).then(() => true);
  try {
    const [pid, helper] = await vi.waitFor(async () => {
      const pids = await hung.pids();
      expect(pids).toHaveLength(2);
      return pids;
    }, { timeout: 2500 });
    if (!pid || !helper) throw new Error('The CLI fixture did not record both PIDs');
    stop.abort();
    expect(await Promise.race([finished, delay(1250, false, { signal: limit.signal })])).toBe(true);
    await vi.waitFor(async () => expect(await processExited(pid)).toBe(true));
    if (process.platform !== 'win32') await vi.waitFor(async () => expect(await processExited(helper)).toBe(true));
    expect(command.mock.calls.map(([args]) => args.slice(0, 2))).toEqual([['worktree', 'ps'], ['tab', 'current']]);
    expect(request).not.toHaveBeenCalled();
  } finally {
    stop.abort();
    limit.abort();
    try { await hung.stop(); await finished; }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
});

test('dispatches the only message in a new thread through the scoped Orca destination', async () => {
  const orca = fakeOrca();
  const command = vi.fn(orca.run);
  const app = await agentFixture({ orcaCommand: command });
  try {
    orca.state.origin = app.control();
    orca.state.workingCopyId = app.workingCopyId;
    const headers = { 'User-Agent': electron };
    const { selectedTarget: destination } = await app.targets(headers);
    expect(destination?.providerId).toBe('orca');
    const body = 'Review this new discussion';
    const { thread, input } = await app.comment(body);
    expect(thread.messages).toHaveLength(1);
    const response = await app.request('/api/comments/' + thread.id + '/dispatch-agent', { ...input, destination }, headers);
    const { dispatch } = await jsonData(response, z.object({ dispatch: agentDeliveryReceiptSchema }));
    expect(dispatch.messageId).toBe(input.messageId);
    await vi.waitFor(async () => {
      expect(await app.statuses(thread.id)).toMatchObject([{
        messageId: input.messageId, dispatch: { delivery: { phase: 'settled', status: 'accepted' } },
      }]);
    });
    const calls = command.mock.calls.filter(([args]) => args[0] === 'orchestration' && args[1] === 'send');
    expect(calls).toEqual([[expect.arrayContaining(['--to', orca.state.targetRef, '--thread-id', dispatch.dispatchId])]]);
    expect(orca.state.sent).toEqual([expect.stringContaining(body)]);
    expect(orca.state.sent[0]).toContain('threadId=' + thread.id);
  } finally { await app.close(); }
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
    state.workingCopyId = workingCopyId;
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

test.each(['address', 'orcaSessionId'])('discovers an open Orca 1.4.281 chat through %s when no browser has focus', async field => {
  const uuid = 'a4f3f75e-d8ca-4a62-8078-cfe4244159d1';
  const address = 'orca_session_id:' + uuid;
  const worktreeId = 'worktree-fixture';
  const paneKey = 'chat-tab:chat-leaf';
  const tab = { browserPageId: 'browser-page', worktreeId, url: origin, active: true };
  const run = vi.fn(async ([resource, action, target]: string[]) => {
    if (resource === 'tab' && action === 'current') throw new Error('browser_no_tab');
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
  expect(run).toHaveBeenCalledWith(['agent', 'show', address, '--json'], expect.any(AbortSignal), 'discovery');
});

test('uses the active workspace browser tab even when the global tab list reports stale focus', async () => {
  const { run, state } = fakeOrca();
  const orca = vi.fn(async (args: string[]) => {
    if (args[0] === 'tab' && args[1] === 'current') {
      return args.includes('id:worktree-fixture') ? { tab: await run(args) } : { tab: null };
    }
    if (args[0] === 'tab' && args[1] === 'list') {
      return { tabs: [
        { worktreeId: 'worktree-fixture', browserPageId: 'page-fixture', url: state.origin, active: false },
        { worktreeId: 'another-worktree', browserPageId: 'another-page', url: state.origin, active: true },
      ] };
    }
    return run(args);
  });

  expect(await discoverOrca(orca, state.origin, electron)).toMatchObject([
    { ideId: 'orca', currentAgent: { targetRef: state.targetRef } },
  ]);
});

test('uses the sole loaded editor with a verified chat when no browser tab is active', async () => {
  const { run, state } = fakeOrca();
  state.activePane = 'none';
  state.chatOpen = true;
  const editor = { worktreeId: 'worktree-fixture', browserPageId: 'page-fixture', url: state.origin, active: false, loaded: true };
  const tabs = [editor];
  const orca = async (args: string[]) => {
    if (args[0] === 'tab' && args[1] === 'current') throw new Error('browser_no_tab');
    if (args[0] === 'tab' && args[1] === 'list') return { tabs };
    return run(args);
  };

  expect(await discoverOrca(orca, state.origin, electron)).toMatchObject([
    { currentAgent: { targetRef: 'orca_session_id:fixture' } },
  ]);
  tabs.push({ ...editor, browserPageId: 'second-editor' });
  expect(await discoverOrca(orca, state.origin, electron)).toEqual([]);
  tabs[1] = { ...editor, browserPageId: 'other-site', url: 'https://example.test', active: true };
  expect(await discoverOrca(orca, state.origin, electron)).toMatchObject([
    { currentAgent: { targetRef: 'orca_session_id:fixture' } },
  ]);
});

test('Linux resolves the AppImage shim even with an empty service path', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'design-orca-home-'));
  try {
    const directory = path.join(home, '.config', 'orca', 'linux-orca-cli-shim');
    await mkdir(directory, { recursive: true });
    const executable = path.join(directory, 'orca');
    await writeFile(executable, '', { mode: 0o700 });
    expect(await resolveOrcaCli('linux', { HOME: home, PATH: '' })).toBe(executable);
    const config = path.join(home, 'config');
    const xdgShim = path.join(config, 'orca', 'linux-orca-cli-shim', 'orca');
    await mkdir(path.dirname(xdgShim), { recursive: true });
    await writeFile(xdgShim, '', { mode: 0o700 });
    expect(await resolveOrcaCli('linux', { HOME: home, PATH: '/usr/bin:/bin', XDG_CONFIG_HOME: config })).toBe(xdgShim);
    expect(await resolveOrcaCli('linux', { HOME: home, ORCA_CLI_COMMAND: '/usr/bin/orca' })).toBeUndefined();
  } finally { await rm(home, { recursive: true, force: true }); }
});
