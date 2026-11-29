import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, test } from 'vitest';
import packageMetadata from '../../package.json' with { type: 'json' };
import { tryAcquireFileLease } from '../../src/project/file-lease.js';
import { ensureDesignWorkspace } from '../../src/project/design-workspace.js';
import { discoverDaemon, startOrJoinDaemon } from '../../src/service/daemon.js';

const staleDescriptor = (pid: number) => ({
  schemaVersion: 1, pid, processStartTime: '2026-11-01T00:00:00.000Z',
  version: packageMetadata.version, ipcToken: randomBytes(32).toString('base64url'),
  controlOrigin: 'http://127.0.0.1:1', previewOrigin: 'http://127.0.0.1:2',
});

test.each(['dead PID', 'reused PID', 'abandoned recovery', 'empty', 'malformed'] as const)(
  'concurrent starters recover a %s lock once and publish a healthy daemon',
  async kind => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'helpra-daemon-'));
    const layout = await ensureDesignWorkspace(undefined, { HELPRA_DESIGN_HOME: root });
    const options = { stateDir: layout.runtime, registryDir: layout.root };
    const stale = staleDescriptor(kind === 'reused PID' ? process.pid : 2147483647);
    try {
      const raw = kind === 'empty' ? '' : kind === 'malformed' ? '{"pid":' : JSON.stringify(stale);
      await writeFile(layout.daemonLock, raw, { mode: 0o600 });
      if (kind === 'abandoned recovery') await writeFile(`${layout.daemonLock}.recovery-${stale.ipcToken}`, '');
      const started = await Promise.all(Array.from({ length: 3 }, () => startOrJoinDaemon(layout.daemonLock, options)));
      try {
        const descriptor = await discoverDaemon(layout.daemonLock);
        expect(started.filter(result => Boolean(result.owned))).toHaveLength(1);
        expect(started.map(result => result.descriptor.controlOrigin)).toEqual(Array(3).fill(descriptor?.controlOrigin));
        expect(descriptor?.pid).toBe(process.pid);
        expect(descriptor?.ipcToken).not.toBe(stale.ipcToken);
        if (process.platform !== 'win32') expect((await stat(layout.daemonLock)).mode & 0o777).toBe(0o600);
        expect((await fetch(`${descriptor?.controlOrigin}/api/identity`)).status).toBe(200);
        // A stale diagnostic PID cannot displace an authenticated, healthy listener.
        const oldPid = { ...descriptor, pid: 2147483647 };
        await writeFile(layout.daemonLock, JSON.stringify(oldPid));
        expect(await discoverDaemon(layout.daemonLock)).toEqual(oldPid);
      } finally {
        await Promise.all(started.map(result => result.owned?.close()));
      }
      expect(await discoverDaemon(layout.daemonLock)).toBeUndefined();
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 5000,
);

test('a startup lease times out cleanly and a later invocation can retry', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'helpra-daemon-timeout-'));
  const layout = await ensureDesignWorkspace(undefined, { HELPRA_DESIGN_HOME: root });
  try {
    const release = await tryAcquireFileLease(`${layout.daemonLock}.lease`);
    if (!release) throw new Error('Expected to own the fixture lease');
    try {
      await expect(startOrJoinDaemon(layout.daemonLock, { stateDir: layout.runtime }, 100))
        .rejects.toMatchObject({ code: 'service_unavailable' });
      expect(await discoverDaemon(layout.daemonLock)).toBeUndefined();
    } finally { release(); }
    const restarted = await startOrJoinDaemon(layout.daemonLock, { stateDir: layout.runtime });
    try { expect(await discoverDaemon(layout.daemonLock)).toEqual(restarted.descriptor); }
    finally { await restarted.owned?.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the npm entrypoint starts a daemon on demand and reuse survives closing a stdio client', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'helpra-mcp-bin-'));
  const layout = await ensureDesignWorkspace(undefined, { HELPRA_DESIGN_HOME: root });
  const clients = ['first', 'second'].map(name => {
    const env = { HELPRA_DESIGN_HOME: root, NODE_OPTIONS: process.env.NODE_OPTIONS ?? '' };
    const transport = new StdioClientTransport({
      command: process.execPath, args: ['bin/helpra-design.mjs', 'mcp'], env, stderr: 'pipe',
    });
    return { transport, client: new Client({ name, version: '1.0.0' }) };
  });
  try {
    await Promise.all(clients.map(({ client, transport }) => client.connect(transport, { timeout: 30_000 })));
    const primary = clients[0]?.client;
    const secondary = clients[1]?.client;
    if (!primary || !secondary) throw new Error('Expected both MCP clients');
    const first = await discoverDaemon(layout.daemonLock);
    expect(first?.pid).toBeGreaterThan(0);
    expect((await primary.listTools()).tools.some(tool => tool.name === 'design_list_projects')).toBe(true);
    await primary.close();
    expect(await secondary.callTool({ name: 'design_list_projects', arguments: {} })).toMatchObject({ isError: false });
    expect((await discoverDaemon(layout.daemonLock))?.pid).toBe(first?.pid);
  } finally {
    await Promise.allSettled(clients.map(({ client }) => client.close()));
    const lock = await readFile(layout.daemonLock, 'utf8').catch(() => undefined);
    if (lock) {
      const daemon = await discoverDaemon(layout.daemonLock);
      if (daemon) {
        process.kill(daemon.pid, 'SIGTERM');
        if (process.platform !== 'win32') {
          for (let index = 0; index < 100; index++) {
            if (!await readFile(layout.daemonLock).catch(() => undefined)) break;
            await delay(30);
          }
        }
      }
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 40_000);
