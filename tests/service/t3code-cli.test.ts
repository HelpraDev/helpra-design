import { lstat, mkdtemp, rm } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resolveT3Cli, runT3, T3Cli } from '../../src/service/agent/t3code-cli.js';
import { t3Fixture } from '../fixtures/t3code.js';

describe('T3 CLI resolution', () => {
  const executableFile = {
    realpath: vi.fn(async (filename: string) => filename),
    access: vi.fn(async () => {}),
    stat: lstat,
  };
  let fixtureDirectory: string;
  let file: Stats;

  beforeAll(async () => {
    fixtureDirectory = await mkdtemp(path.join(tmpdir(), 'helpra-cli-resolution-'));
    file = await lstat(process.execPath);
  });
  afterAll(async () => rm(fixtureDirectory, { recursive: true, force: true }));

  it.each(['linux', 'darwin'] as const)('uses POSIX PATH and keeps the invocation path on %s', async platform => {
    const realpath = vi.fn(async (filename: string) => {
      if (filename.startsWith('/stale/')) throw Object.assign(new Error('stale link'), { code: 'ENOENT' });
      return '/approved/target';
    });
    const result = await resolveT3Cli({ platform, env: { PATH: ':/stale:relative:/Apps/Т3 tools' },
      fs: { ...executableFile, realpath, stat: async () => file } });
    expect(result).toMatchObject({ command: { executable: '/Apps/Т3 tools/t3', prefixArgs: [] } });
    expect(realpath.mock.calls.map(([item]) => item)).toEqual(['/stale/t3', '/Apps/Т3 tools/t3']);
  });

  it('checks native names, case-insensitive Windows PATH, spaces, Cyrillic and UNC', async () => {
    const realpath = vi.fn(async (filename: string) => {
      if (filename.startsWith('C:')) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return filename;
    });
    const fs = { ...executableFile, realpath, stat: async () => file };
    const result = await resolveT3Cli({ platform: 'win32', env: { Path: 'C:\\Tools;;relative;\\\\files\\Provisioned\\Т3 Code' }, fs });
    expect(result).toMatchObject({ command: { executable: '\\\\files\\Provisioned\\Т3 Code\\t3.exe' } });
    expect(realpath.mock.calls.map(([item]) => item)).toEqual(['C:\\Tools\\t3.exe', '\\\\files\\Provisioned\\Т3 Code\\t3.exe']);
    expect(await resolveT3Cli({ platform: 'win32', env: { t3_cli_command: 'C:\\Т3 tools\\entry.mjs' },
      fs: { ...fs, realpath: executableFile.realpath }, node: 'C:\\Node\\node.exe' }))
      .toMatchObject({ command: { executable: 'C:\\Node\\node.exe', prefixArgs: ['C:\\Т3 tools\\entry.mjs'] } });
    expect(await resolveT3Cli({ platform: 'win32', env: { T3_CLI_COMMAND: 't3.cmd', Path: 'C:\\Tools' }, fs }))
      .toEqual({ error: 'cli_unsupported' });
    expect(await resolveT3Cli({ platform: 'win32', env: { Path: 'C:\\Tools' }, fs })).toEqual({ error: 'cli_unsupported' });
  });

  it('rejects command lines and ignores untrusted relative PATH entries', async () => {
    const fs = { ...executableFile, stat: async () => file };
    for (const override of ['t3 --version', './t3', 'npx;t3']) {
      expect(await resolveT3Cli({ env: { PATH: '/tools', T3_CLI_COMMAND: override }, fs })).toEqual({ error: 'cli_unsupported' });
    }
    expect(await resolveT3Cli({ platform: 'linux', env: { PATH: ':.:bin' }, fs })).toEqual({ error: 'cli_not_found' });
    const access = async () => { throw Object.assign(new Error('not executable'), { code: 'EACCES' }); };
    expect(await resolveT3Cli({ platform: 'linux', env: { T3_CLI_COMMAND: '/Apps/T3 Code/t3' }, fs: { ...fs, access } }))
      .toEqual({ error: 'cli_unsupported' });
  });

  it('probes the actual CLI process and rejects non-T3 versions and missing capabilities', async () => {
    const fixture = await t3Fixture(fixtureDirectory);
    const cli = () => new T3Cli({ env: fixture.env, serviceRoot: fixture.directory });
    expect(await cli().command()).toMatchObject({ version: '0.1.13', command: { executable: process.execPath } });
    await fixture.configure({ version: 'Other Tool v1.2.3' });
    expect(await cli().command()).toEqual({ error: 'cli_unsupported' });
    await fixture.configure({ unsupported: true });
    expect(await cli().command()).toEqual({ error: 'cli_unsupported' });
  });

  it('launches this OS native executable via an absolute override', async () => {
    const result = await resolveT3Cli({ env: { T3_CLI_COMMAND: process.execPath } });
    if (!('command' in result)) throw new Error('The native Node launcher did not resolve');
    expect(await runT3(result.command, ['--version'], { cwd: fixtureDirectory, kind: 'probe', env: process.env }))
      .toMatchObject({ outcome: 'ok', stdout: expect.stringContaining(process.version) });
  });

  it('distinguishes a spawn failure from a running process whose output or time exceeds limits', async () => {
    const node = { executable: process.execPath, prefixArgs: ['-e'], invocationPath: process.execPath, identity: 'node' };
    const opts = { cwd: fixtureDirectory, kind: 'probe' as const, env: process.env };
    expect(await runT3({ ...node, executable: path.join(fixtureDirectory, 'missing') }, [], opts))
      .toMatchObject({ outcome: 'not-started' });
    expect(await runT3(node, ['process.stdout.write("x".repeat(70000))'], opts)).toMatchObject({ outcome: 'indeterminate' });
    expect(await runT3(node, ['setInterval(() => {}, 1000)'], opts)).toMatchObject({ outcome: 'indeterminate' });
  });
});
