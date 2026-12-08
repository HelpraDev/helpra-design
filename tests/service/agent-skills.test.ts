import * as fs from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AGENT_SKILL_FILES, EXTRACTION_GUIDE } from '../../src/guide/guide.constants.js';
import { main } from '../../src/service/cli.js';

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual, closeSync: vi.fn(actual.closeSync), openSync: vi.fn(actual.openSync),
    renameSync: vi.fn(actual.renameSync), unlinkSync: vi.fn(actual.unlinkSync),
    rmdirSync: vi.fn(actual.rmdirSync), writeFileSync: vi.fn(actual.writeFileSync),
  };
});

const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
const platform = Object.getOwnPropertyDescriptor(process, 'platform');
const marker = '<!-- helpra-design-skill:managed -->';
const directories = {
  agents: '.agents', claude: '.claude', codex: '.codex', antigravity: path.join('.gemini', 'antigravity'),
};
type Agent = keyof typeof directories;
let home: string;
let stdout: string;
let stderr: string;
let exitCode: typeof process.exitCode;

function agentRoot(agent: Agent): string {
  return path.join(home, directories[agent]);
}

function target(member = 'SKILL.md', agent: Agent = 'codex'): string {
  return path.join(agentRoot(agent), 'skills', 'helpra-design', member);
}

async function command(...flags: string[]): Promise<void> {
  stdout = '';
  stderr = '';
  process.exitCode = undefined;
  await main(['skills', 'install', ...flags]);
}

function codex(...flags: string[]): Promise<void> {
  return command('--agents', 'codex', ...flags);
}

function missing(file: string) {
  return expect(lstat(file)).rejects.toMatchObject({ code: 'ENOENT' });
}

async function installedBundle(): Promise<Buffer[]> {
  const contents = await Promise.all(AGENT_SKILL_FILES.map(member => readFile(target(member))));
  for (const content of contents) expect(content.toString('utf8')).toContain(marker);
  return contents;
}

beforeEach(async () => {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'helpra-agent-skills-')));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { stdout += String(chunk); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { stderr += String(chunk); return true; });
  vi.mocked(fs.closeSync).mockReset().mockImplementation(realFs.closeSync);
  vi.mocked(fs.openSync).mockReset().mockImplementation(realFs.openSync);
  vi.mocked(fs.renameSync).mockReset().mockImplementation(realFs.renameSync);
  vi.mocked(fs.rmdirSync).mockReset().mockImplementation(realFs.rmdirSync);
  vi.mocked(fs.unlinkSync).mockReset().mockImplementation(realFs.unlinkSync);
  vi.mocked(fs.writeFileSync).mockReset().mockImplementation(realFs.writeFileSync);
  exitCode = process.exitCode;
});

afterEach(async () => {
  process.exitCode = exitCode;
  if (platform) Object.defineProperty(process, 'platform', platform);
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

test.each(['linux', 'darwin', 'win32'])('installs, updates atomically, reports status, and uninstalls with %s platform value', async value => {
  Object.defineProperty(process, 'platform', { value, configurable: true });
  await codex();
  const original = await installedBundle();
  expect(stdout).toBe('codex: not detected, installed\n');
  const stale = Buffer.concat([original[0] ?? Buffer.alloc(0), Buffer.from('\nPrevious revision.\n')]);
  await writeFile(target(), stale);
  await codex('--status');
  expect(stdout).toContain(', outdated (partial update)');
  const openFiles = new Set<number>();
  vi.mocked(fs.openSync).mockImplementation((file, flags, mode) => {
    const descriptor = realFs.openSync(file, flags, mode);
    openFiles.add(descriptor);
    return descriptor;
  });
  vi.mocked(fs.closeSync).mockImplementation(descriptor => {
    realFs.closeSync(descriptor);
    openFiles.delete(descriptor);
  });
  let checkedReplacement = false;
  vi.mocked(fs.renameSync).mockImplementation((source, destination) => {
    expect(openFiles.size).toBe(0);
    if (String(destination) === target()) {
      expect(realFs.readFileSync(destination)).toEqual(stale);
      expect(path.dirname(String(source))).toBe(path.dirname(String(destination)));
      expect(path.basename(String(source))).toMatch(/^\.helpra-skill-[\w-]+\.tmp$/);
      checkedReplacement = true;
    }
    realFs.renameSync(source, destination);
  });
  await codex();
  expect(checkedReplacement).toBe(true);
  expect(stdout).toContain(', updated');
  expect(vi.mocked(fs.unlinkSync)).not.toHaveBeenCalledWith(target());
  await expect(installedBundle()).resolves.toEqual(original);
  await codex('--status');
  expect(stdout).toContain(', installed');
  vi.mocked(fs.unlinkSync).mockImplementation(file => {
    expect(openFiles.size).toBe(0);
    realFs.unlinkSync(file);
  });
  await codex('--uninstall');
  expect(stdout).toContain(', removed');
  await missing(path.dirname(target(EXTRACTION_GUIDE)));
  await missing(path.dirname(target()));
});

test('detects supported roots and validates explicit selections before creating anything', async () => {
  await mkdir(path.join(home, '.gemini'));
  await command();
  expect(stdout).toContain('No supported agent environments detected');
  await missing(agentRoot('antigravity'));
  await expect(command('--agents', 'codex,unknown')).rejects.toThrow('Unknown agent "unknown"');
  await expect(command('--agents')).rejects.toThrow('--agents');
  await expect(command('--status', '--uninstall')).rejects.toThrow('--status');
  await missing(agentRoot('codex'));
  for (const agent of Object.keys(directories) as Agent[]) await mkdir(agentRoot(agent));
  await command('--agents', 'codex,agents', '--agents=codex');
  expect(stdout.match(/codex:/g)).toHaveLength(1);
  await missing(target('SKILL.md', 'claude'));
  await command();
  for (const agent of Object.keys(directories) as Agent[]) expect(await readFile(target('SKILL.md', agent), 'utf8')).toContain(marker);
});

test('keeps an up-to-date installation unchanged', async () => {
  await codex();
  const past = new Date('2020-01-01');
  await utimes(target(), past, past);
  vi.mocked(fs.renameSync).mockClear();
  await codex();
  expect(stdout).toContain('up-to-date');
  expect((await lstat(target())).mtime).toEqual(past);
  expect(fs.renameSync).not.toHaveBeenCalled();
});

test.each(['install', 'uninstall'])('refuses %s before staging when the last reference is foreign', async action => {
  await codex();
  const original = await installedBundle();
  const stale = Buffer.concat([original[0] ?? Buffer.alloc(0), Buffer.from('\nOld revision.\n')]);
  await writeFile(target(), stale);
  const foreign = target('references/comments-and-anchors.md');
  const custom = `Custom reference quoting the marker:\n${marker}\n`;
  await writeFile(foreign, custom);
  vi.mocked(fs.renameSync).mockClear();
  vi.mocked(fs.unlinkSync).mockClear();
  vi.mocked(fs.writeFileSync).mockClear();
  await codex(...(action === 'uninstall' ? ['--uninstall'] : []));
  expect(process.exitCode).toBe(1);
  expect(stdout).toContain('unmanaged');
  expect(fs.renameSync).not.toHaveBeenCalled();
  expect(fs.unlinkSync).not.toHaveBeenCalled();
  expect(fs.writeFileSync).not.toHaveBeenCalled();
  await expect(readFile(target())).resolves.toEqual(stale);
  await expect(readFile(foreign, 'utf8')).resolves.toBe(custom);
});

test('refuses symlinked agent roots, skills directories, bundle roots and references', async () => {
  const outside = path.join(home, 'outside');
  await mkdir(outside);
  const sentinel = path.join(outside, 'SKILL.md');
  await writeFile(sentinel, 'Keep this.');
  const redirects = [
    path.join(home, '.gemini'), path.join(agentRoot('codex'), 'skills'),
    path.dirname(target('SKILL.md', 'claude')), path.dirname(target(EXTRACTION_GUIDE, 'agents')),
  ];
  for (const redirect of redirects) {
    await mkdir(path.dirname(redirect), { recursive: true });
    await symlink(outside, redirect, 'junction');
  }
  for (const action of [['--status'], [], ['--uninstall']]) {
    await command('--agents', 'agents,claude,codex,antigravity', ...action);
    expect(stdout.match(/unsafe path/g)).toHaveLength(4);
    for (const redirect of redirects) expect((await lstat(redirect)).isSymbolicLink()).toBe(true);
    expect(await readdir(outside)).toEqual(['SKILL.md']);
    await expect(readFile(sentinel, 'utf8')).resolves.toBe('Keep this.');
  }
});

test.skipIf(process.platform === 'win32')('refuses a symlinked file even when it points to managed bytes', async () => {
  await codex();
  const foreign = path.join(home, 'outside.md');
  await writeFile(foreign, await readFile(target(EXTRACTION_GUIDE)));
  await rm(target(EXTRACTION_GUIDE));
  await symlink(foreign, target(EXTRACTION_GUIDE));
  await codex('--uninstall');
  expect(stdout).toContain('unsafe path');
  expect((await lstat(target(EXTRACTION_GUIDE))).isSymbolicLink()).toBe(true);
  await expect(readFile(target(), 'utf8')).resolves.toContain(marker);
});

test('refuses a directory in place of a skill member', async () => {
  await mkdir(target(EXTRACTION_GUIDE), { recursive: true });
  await codex();
  expect(stdout).toContain('unsafe path');
  await missing(target());
  expect((await lstat(target(EXTRACTION_GUIDE))).isDirectory()).toBe(true);
});

test.each(['install', 'update', 'uninstall'])('restores the previous bundle on a second-member %s failure', async action => {
  let previous: Buffer[] | undefined;
  if (action !== 'install') {
    await codex();
    if (action === 'update') {
      for (const member of AGENT_SKILL_FILES) await writeFile(target(member), await readFile(target(member), 'utf8') + '\nOld.\n');
    }
    previous = await installedBundle();
  }
  let firstChanged = false;
  if (action === 'uninstall') {
    vi.mocked(fs.unlinkSync).mockImplementation(file => {
      if (String(file) === target(EXTRACTION_GUIDE)) {
        firstChanged = !realFs.existsSync(target());
        throw new Error('Second removal failed');
      }
      realFs.unlinkSync(file);
    });
  } else {
    vi.mocked(fs.renameSync).mockImplementation((source, destination) => {
      if (String(destination) === target(EXTRACTION_GUIDE)) {
        const current = realFs.readFileSync(target());
        firstChanged = previous ? !current.equals(previous[0] ?? Buffer.alloc(0)) : current.includes(marker);
        throw new Error('Second publish failed');
      }
      realFs.renameSync(source, destination);
    });
  }
  await codex(...(action === 'uninstall' ? ['--uninstall'] : []));
  expect(firstChanged).toBe(true);
  expect(process.exitCode).toBe(1);
  if (previous) await expect(installedBundle()).resolves.toEqual(previous);
  else for (const member of AGENT_SKILL_FILES) await missing(target(member));
  expect((await readdir(path.dirname(target()))).some(file => file.endsWith('.tmp'))).toBe(false);
  expect((await readdir(path.dirname(target(EXTRACTION_GUIDE)))).some(file => file.endsWith('.tmp'))).toBe(false);
});

test('stages every member before publishing the first', async () => {
  vi.mocked(fs.writeFileSync).mockImplementationOnce(realFs.writeFileSync).mockImplementationOnce(() => {
    throw new Error('Second stage write failed');
  });
  await codex();
  expect(process.exitCode).toBe(1);
  expect(fs.renameSync).not.toHaveBeenCalled();
  expect(await readdir(path.dirname(target()))).toEqual(['references']);
  expect(await readdir(path.dirname(target(EXTRACTION_GUIDE)))).toEqual([]);
});

test('never cleans a renamed-away temporary name reused by another writer', async () => {
  let reused = '';
  vi.mocked(fs.renameSync).mockImplementation((source, destination) => {
    realFs.renameSync(source, destination);
    if (String(destination) === target()) {
      reused = String(source);
      realFs.writeFileSync(source, 'Keep this replacement.', { flag: 'wx' });
    }
  });
  await codex();
  expect(stdout).toContain(', installed');
  await expect(readFile(reused, 'utf8')).resolves.toBe('Keep this replacement.');
});

test('warns about an unrenamed temp cleanup failure without misreporting the rollback', async () => {
  let retained = '';
  vi.mocked(fs.renameSync).mockImplementation((source, destination) => {
    if (String(destination) === target(EXTRACTION_GUIDE)) {
      retained = String(source);
      throw new Error('Publish failed');
    }
    realFs.renameSync(source, destination);
  });
  vi.mocked(fs.unlinkSync).mockImplementation(file => {
    if (String(file) === retained) throw new Error('Temp cleanup failed');
    realFs.unlinkSync(file);
  });
  await codex();
  expect(process.exitCode).toBe(1);
  expect(stdout).toContain('could not access skill files');
  expect(stderr).toContain(JSON.stringify(retained));
  expect(await readdir(path.dirname(retained))).toEqual([path.basename(retained)]);
  await missing(target());
});

test('keeps a replacement of an unrenamed temporary file', async () => {
  let replacement = '';
  vi.mocked(fs.renameSync).mockImplementation((source, destination) => {
    if (String(destination) === target(EXTRACTION_GUIDE)) {
      replacement = String(source);
      realFs.renameSync(source, path.join(home, 'moved-temp'));
      realFs.writeFileSync(source, 'Foreign replacement.', { flag: 'wx' });
      throw new Error('Publish failed');
    }
    realFs.renameSync(source, destination);
  });
  await codex();
  await expect(readFile(replacement, 'utf8')).resolves.toBe('Foreign replacement.');
  expect(stderr).toContain(JSON.stringify(replacement));
  await missing(target());
});

test('detects an interrupted installation and can complete or remove the remaining managed members', async () => {
  await codex();
  await rm(target(EXTRACTION_GUIDE));
  await codex('--status');
  expect(stdout).toContain('partial installation');
  await codex();
  expect(stdout).toContain(', updated');
  await installedBundle();
  await rm(target());
  await codex('--status');
  expect(stdout).toContain('partial installation');
  await codex('--uninstall');
  expect(stdout).toContain(', removed');
  await missing(path.dirname(target()));
});

test('uninstall leaves a nonempty bundle and its foreign files in place', async () => {
  await codex();
  const foreign = path.join(path.dirname(target(EXTRACTION_GUIDE)), 'notes.md');
  await writeFile(foreign, 'Keep this.');
  await codex('--uninstall');
  expect(stdout).toContain(', removed');
  for (const member of AGENT_SKILL_FILES) await missing(target(member));
  await expect(readFile(foreign, 'utf8')).resolves.toBe('Keep this.');
});

test('warns about a retained directory and finishes the remaining cleanup after uninstall', async () => {
  await codex();
  const references = path.dirname(target(EXTRACTION_GUIDE));
  vi.mocked(fs.rmdirSync).mockImplementation(file => {
    if (String(file) === references) throw new Error('Reference folder cleanup failed');
    realFs.rmdirSync(file);
  });
  await codex('--uninstall');
  expect(stdout).toContain(', removed');
  expect(process.exitCode).toBeUndefined();
  expect(fs.rmdirSync).toHaveBeenCalledWith(path.dirname(target()));
  expect(stderr).toContain(JSON.stringify(references));
  expect(await readdir(references)).toEqual([]);
  for (const member of AGENT_SKILL_FILES) await missing(target(member));
});

test('rejects a replaced reference directory before touching files at its new path', async () => {
  const references = path.dirname(target(EXTRACTION_GUIDE));
  let swapped = false;
  vi.mocked(fs.renameSync).mockImplementation((source, destination) => {
    realFs.renameSync(source, destination);
    if (String(destination) !== target()) return;
    realFs.renameSync(references, `${references}-moved`);
    realFs.mkdirSync(references);
    realFs.writeFileSync(target(EXTRACTION_GUIDE), 'Foreign path.');
    swapped = true;
  });
  await codex();
  expect(swapped).toBe(true);
  expect(process.exitCode).toBe(1);
  await expect(readFile(target(EXTRACTION_GUIDE), 'utf8')).resolves.toBe('Foreign path.');
  await missing(target());
});

test('rolls back the first publication when a later live name is claimed after preflight', async () => {
  vi.mocked(fs.renameSync).mockImplementation((source, destination) => {
    realFs.renameSync(source, destination);
    if (String(destination) === target()) {
      realFs.writeFileSync(target(EXTRACTION_GUIDE), 'Foreign file.', { flag: 'wx' });
    }
  });
  await codex();
  expect(process.exitCode).toBe(1);
  expect(stdout).toContain('unsafe path');
  await expect(readFile(target(EXTRACTION_GUIDE), 'utf8')).resolves.toBe('Foreign file.');
  await missing(target());
});
