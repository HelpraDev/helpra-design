import { expect, test } from 'vitest';
import { spawn, execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { updateStatusPath } from '../../src/contracts/application-update.js';
import { ensureDesignWorkspace } from '../../src/project/design-workspace.js';
import { createDemoProject } from '../../src/project/index.js';
import { launchLocalDaemon } from '../../src/service/local-cli.js';

test('CLI readiness, open and context use one running service and shut down', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'helpra-cli-'));
  const root = path.join(directory, 'project');
  await createDemoProject(root);
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/service/cli.ts', 'start', '--state-dir', path.join(directory, 'state'), '--port', '0', '--preview-port', '0'], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const ready = await new Promise<{ controlOrigin: string; agentToken: string }>((resolve, reject) => {
      let stdout = '';
      const timeout = setTimeout(() => reject(new Error('CLI did not become ready.')), 10_000);
      child.once('error', () => { clearTimeout(timeout); reject(new Error('CLI could not start.')); });
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
        if (!stdout.includes('\n')) return;
        try {
          const result = z.object({ event: z.literal('ready'), controlOrigin: z.string(), agentToken: z.string() }).parse(JSON.parse(stdout.split('\n')[0] ?? '{}'));
          clearTimeout(timeout); resolve(result);
        } catch { clearTimeout(timeout); reject(new Error('CLI returned invalid readiness metadata.')); }
      });
    });
    const env = { ...process.env, DESIGN_CONTROL_ORIGIN: ready.controlOrigin, DESIGN_AGENT_TOKEN: ready.agentToken };
    const run = promisify(execFile);
    const opened = await run(process.execPath, ['--import', 'tsx', 'src/service/cli.ts', 'open', root], { cwd: process.cwd(), env });
    const project = z.object({ ok: z.literal(true), data: z.object({ workingCopyId: z.string(), projectId: z.string() }) }).parse(JSON.parse(opened.stdout));
    expect(opened.stdout).not.toContain(directory);
    const context = await run(process.execPath, ['--import', 'tsx', 'src/service/cli.ts', 'context', project.data.workingCopyId], { cwd: process.cwd(), env });
    expect(JSON.parse(context.stdout)).toMatchObject({ ok: true, data: { projectId: project.data.projectId, workingCopyId: project.data.workingCopyId } });
  } finally {
    child.kill('SIGTERM');
    await once(child, 'exit');
    await rm(directory, { recursive: true, force: true });
  }
});

test('the packaged entrypoint routes agent and human commands through the running daemon without connection env', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'helpra-cli-discovery-'));
  const home = path.join(directory, 'home');
  const root = path.join(directory, 'project');
  await createDemoProject(root);
  const env: NodeJS.ProcessEnv = { ...process.env, HELPRA_DESIGN_HOME: home };
  for (const key of ['DESIGN_CONTROL_ORIGIN', 'DESIGN_AGENT_TOKEN', 'DESIGN_HUMAN_TOKEN']) delete env[key];
  const bin = path.resolve('bin/helpra-design.mjs');
  const child = spawn(process.execPath, [bin, 'start', '--port', '0', '--preview-port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  try {
    const [line] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(10_000) }),
      exit.then(() => { throw new Error('CLI stopped before readiness'); }),
    ]);
    expect(JSON.parse(String(line))).toMatchObject({ event: 'ready' });
    const lock = path.join(home, 'state', 'daemon.lock');
    const owner = await readFile(lock, 'utf8');
    const run = async (...args: string[]) => JSON.parse((await promisify(execFile)(
      process.execPath, [bin, ...args], { env, cwd: directory, timeout: 10_000 },
    )).stdout);
    const project = await run('open', path.relative(directory, root));
    expect(project).toMatchObject({ ok: true, data: { projectId: 'project-helpra-demo' } });
    expect(await run('context', project.data.workingCopyId)).toMatchObject({ ok: true, data: { workingCopyId: project.data.workingCopyId } });
    expect(await run('design-systems', 'list')).toMatchObject({ ok: true });
    const input = path.join(directory, 'recents.json');
    await writeFile(input, '{}');
    expect(await run('call', 'design_list_recents', '--input', input)).toMatchObject({ ok: true });
    expect(await readFile(lock, 'utf8')).toBe(owner);
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await exit;
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);

test('a CLI launched in the legacy working directory opens the existing registry without env', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'helpra-cli-legacy-'));
  const home = path.join(cwd, 'home');
  const registry = path.join(cwd, '.local', 'service');
  await mkdir(registry, { recursive: true });
  await writeFile(path.join(registry, 'registry.json'), '{"schemaVersion":1,"entries":[]}');
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of ['HELPRA_DESIGN_HOME', 'DESIGN_STATE_DIR']) delete env[key];
  const child = spawn(process.execPath, [path.resolve('bin/helpra-design.mjs'), 'start', '--port', '0', '--preview-port', '0'], {
    env, cwd, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  try {
    await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(10_000) }),
      exit.then(() => { throw new Error('CLI stopped before readiness'); }),
    ]);
    const lock = JSON.parse(await readFile(path.join(registry, 'state', 'daemon.lock'), 'utf8'));
    expect(lock.pid).toBe(child.pid);
    await expect(readFile(path.join(home, '.helpra', 'design', 'registry.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await exit;
    await rm(cwd, { recursive: true, force: true });
  }
}, 15_000);

test('start declines to reuse a daemon whose update mode differs from the requested mode', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'helpra-cli-update-mode-'));
  let running: Awaited<ReturnType<typeof launchLocalDaemon>> | undefined;
  try {
    const layout = await ensureDesignWorkspace(root);
    running = await launchLocalDaemon(layout, 0, 0, 'self_update');
    const { controlOrigin, previewOrigin, ipcToken } = running.descriptor;
    const owner = await readFile(layout.daemonLock, 'utf8');
    const exec = promisify(execFile);
    const start = (flag: string) => exec(process.execPath, [path.resolve('bin/helpra-design.mjs'), 'start', flag,
      '--state-dir', root, '--port', '0', '--preview-port', '0'], { timeout: 10_000 });

    await expect(start('--update-mode=kubernetes')).rejects.toMatchObject({
      code: 1, stdout: '', stderr: expect.stringContaining('uses update mode self_update. Stop it before starting with --update-mode=kubernetes.'),
    });
    const joined = await start('--update-mode=self_update');
    expect(JSON.parse(joined.stdout)).toMatchObject({ event: 'ready', controlOrigin, previewOrigin });
    expect(await readFile(layout.daemonLock, 'utf8')).toBe(owner);
    const status = await fetch(controlOrigin + updateStatusPath, { headers: { Authorization: `Bearer ${ipcToken}` } });
    expect(await status.json()).toMatchObject({ data: { mode: 'self_update' } });
  } finally {
    await running?.owned?.close();
    await rm(root, { recursive: true, force: true });
  }
});
