import * as fs from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { main } from '../../src/service/cli.js';
import { launchLocalDaemon } from '../../src/service/local-cli.js';

const { question, promptStreams } = vi.hoisted(() => ({
  question: vi.fn<(prompt: string) => Promise<string>>(),
  promptStreams: vi.fn<() => { input: PassThrough; output: PassThrough } | undefined>(),
}));
vi.mock('node:readline/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:readline/promises')>();
  return {
    ...actual,
    createInterface: (options: Parameters<typeof actual.createInterface>[0]) => {
      const streams = promptStreams();
      return streams ? actual.createInterface({ ...options, ...streams }) :
        { question, on: vi.fn(), once: vi.fn(), close: vi.fn() };
    },
  };
});
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual, openSync: vi.fn(actual.openSync),
  };
});
vi.mock('../../src/service/local-cli.js', () => ({
  closeOnSignals: vi.fn(),
  launchLocalDaemon: vi.fn(async () => ({ descriptor: { controlOrigin: 'http://127.0.0.1:17000', previewOrigin: 'http://127.0.0.1:17001' } })),
  openLocalUi: vi.fn(),
}));

const marker = '<!-- helpra-design-skill:managed -->';
const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
let home: string;
let stderr: string;
let originalExitCode: typeof process.exitCode;
const stdinTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
const stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
const stderrTTY = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');

function codexRoot(): string {
  return path.join(home, '.codex');
}

function skillFile(): string {
  return path.join(codexRoot(), 'skills', 'helpra-design', 'SKILL.md');
}

async function uninstall(): Promise<void> {
  await main(['skills', 'install', '--uninstall']);
}

function terminal(input = true, output = true, errorOutput = output): void {
  Object.defineProperty(process.stdin, 'isTTY', { value: input, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: output, configurable: true });
  Object.defineProperty(process.stderr, 'isTTY', { value: errorOutput, configurable: true });
}

beforeEach(async () => {
  terminal(false, false);
  home = await mkdtemp(path.join(os.tmpdir(), 'helpra-agent-skills-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  vi.stubEnv('HELPRA_DESIGN_HOME', path.join(home, 'workspace'));
  vi.stubEnv('DESIGN_EMBED_PARENT_ORIGIN', 'test');
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  vi.stubEnv('CI', undefined);
  vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { stderr += String(chunk); return true; });
  stderr = '';
  originalExitCode = process.exitCode;
  process.exitCode = undefined;
  question.mockReset().mockResolvedValue('');
  promptStreams.mockReset();
  vi.mocked(fs.openSync).mockReset().mockImplementation(realFs.openSync);
});

afterEach(async () => {
  process.exitCode = originalExitCode;
  if (stdinTTY) Object.defineProperty(process.stdin, 'isTTY', stdinTTY);
  else Reflect.deleteProperty(process.stdin, 'isTTY');
  if (stdoutTTY) Object.defineProperty(process.stdout, 'isTTY', stdoutTTY);
  else Reflect.deleteProperty(process.stdout, 'isTTY');
  if (stderrTTY) Object.defineProperty(process.stderr, 'isTTY', stderrTTY);
  else Reflect.deleteProperty(process.stderr, 'isTTY');
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

test.each([
  { name: 'piped stdin', streams: [false, true, true] as const },
  { name: 'piped stdout', streams: [true, false, true] as const },
  { name: 'redirected stderr', streams: [true, true, false] as const },
])('skips the offer with $name', async ({ streams }) => {
  await mkdir(codexRoot());
  terminal(...streams);
  for (const args of [['start', '--port', '0'], ['setup'], ['connect']]) await main(args);
  expect(question).not.toHaveBeenCalled();
  expect(stderr).toBe('');
  terminal();
  question.mockResolvedValueOnce('N');
  await main(['start', '--port', '0']);
  expect(question).toHaveBeenCalledOnce();
  await expect(lstat(skillFile())).rejects.toMatchObject({ code: 'ENOENT' });
});

test('skips CI and --no-skills without recording a choice', async () => {
  await mkdir(codexRoot());
  terminal();
  await main(['--no-skills', 'start', '--port', '0']);
  await main(['setup', '--no-skills']);
  await main(['connect', '--no-skills']);
  vi.stubEnv('CI', 'true');
  for (const args of [['start', '--port', '0'], ['setup'], ['connect']]) await main(args);
  expect(question).not.toHaveBeenCalled();
  await expect(lstat(skillFile())).rejects.toMatchObject({ code: 'ENOENT' });
  vi.stubEnv('CI', undefined);
  await main(['start', '--port', '0']);
  expect(question).toHaveBeenCalledOnce();
  expect(question.mock.calls[0]?.[0]).toContain('(codex)? [Y/n]');
  expect(await readFile(skillFile(), 'utf8')).toContain(marker);
  expect(launchLocalDaemon).toHaveBeenCalledWith(expect.anything(), 0, undefined, expect.anything());
  await uninstall();
  await main(['start', '--port', '0']);
  expect(question).toHaveBeenCalledOnce();
});

test.each(['EOF', 'Ctrl+C'])('cancels an active prompt on terminal %s without recording a choice', async cancellation => {
  await mkdir(codexRoot());
  terminal();
  const input = new PassThrough();
  const output = new PassThrough();
  let displayed = '';
  let interrupted = false;
  output.on('data', (chunk: Buffer) => {
    displayed += chunk.toString('utf8');
    if (interrupted || !displayed.includes('[Y/n]')) return;
    interrupted = true;
    queueMicrotask(() => {
      if (cancellation === 'EOF') input.end();
      else input.write('\x03');
    });
  });
  promptStreams.mockReturnValueOnce({ input, output });
  try {
    await main(['start', '--port', '0']);
    expect(interrupted).toBe(true);
    await expect(lstat(skillFile())).rejects.toMatchObject({ code: 'ENOENT' });
    await main(['start', '--port', '0']);
    expect(question).toHaveBeenCalledOnce();
    await expect(readFile(skillFile(), 'utf8')).resolves.toContain(marker);
  } finally {
    input.destroy();
    output.destroy();
  }
}, 5_000);
test('remembers a first-run decline and completion while explicit setup or connect can ask again', async () => {
  await mkdir(codexRoot());
  terminal();
  question.mockResolvedValueOnce('N');
  await main(['start', '--port', '0']);
  await main(['start', '--port', '0']);
  expect(question).toHaveBeenCalledOnce();
  await expect(lstat(skillFile())).rejects.toMatchObject({ code: 'ENOENT' });
  await main(['setup']);
  expect(await readFile(skillFile(), 'utf8')).toContain(marker);
  await main(['setup']);
  expect(question).toHaveBeenCalledTimes(2);
  await uninstall();
  await main(['start', '--port', '0']);
  expect(question).toHaveBeenCalledTimes(2);
  await main(['connect']);
  expect(question).toHaveBeenCalledTimes(3);
  expect(await readFile(skillFile(), 'utf8')).toContain(marker);
});

test('reports an accepted permission failure once and allows an explicit retry', async () => {
  await mkdir(codexRoot());
  terminal();
  vi.mocked(fs.openSync).mockImplementation((file, flags, mode) => {
    if (String(file).endsWith('.tmp')) throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    return realFs.openSync(file, flags, mode);
  });
  await main(['start', '--port', '0']);
  expect(question).toHaveBeenCalledOnce();
  expect(stderr).toContain('check permissions for the agent skills directory');
  expect(stderr).toContain('helpra-design skills install');
  await expect(lstat(skillFile())).rejects.toMatchObject({ code: 'ENOENT' });
  stderr = '';
  await main(['start', '--port', '0']);
  expect(question).toHaveBeenCalledOnce();
  expect(stderr).toBe('');
  vi.mocked(fs.openSync).mockImplementation(realFs.openSync);
  await main(['setup']);
  expect(question).toHaveBeenCalledTimes(2);
  await expect(readFile(skillFile(), 'utf8')).resolves.toContain(marker);
});
