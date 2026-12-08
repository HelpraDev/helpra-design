import { execFile } from 'node:child_process';
import { constants, type Stats } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { T3Config } from './t3code-config.js';

const filesystem = { access, realpath, stat };
export type ResolvedT3Cli = { executable: string; prefixArgs: string[]; invocationPath: string; identity: string };
export type CliResolution = { command: ResolvedT3Cli } | { error: 'cli_not_found' | 'cli_unsupported' };
type CliOptions = {
  platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; node?: string;
  fs?: { access(path: string, mode: number): Promise<void>; realpath(path: string): Promise<string>; stat(path: string): Promise<Stats> };
};

export async function resolveT3Cli({ platform = process.platform, env = process.env, fs = filesystem, node = process.execPath }: CliOptions = {}): Promise<CliResolution> {
  const windows = platform === 'win32';
  const paths = windows ? path.win32 : path.posix;
  const override = windows ? windowsEnv(env, 'T3_CLI_COMMAND') : env.T3_CLI_COMMAND;
  const configured = override ?? (windows ? 't3.exe' : 't3');
  const command = windows && /^[a-zA-Z0-9_-]+$/.test(configured) ? configured + '.exe' : configured;
  const isAbsolute = (name: string) => paths.isAbsolute(name) && (!windows || Boolean(paths.parse(name).root.replaceAll('\\', '')));
  const absolute = isAbsolute(command);
  if (!command || /[\p{Cc}"]/u.test(command) || (!absolute && !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(command))) {
    return { error: 'cli_unsupported' };
  }
  const entry = absolute && /\.(?:[cm]?js)$/i.test(command);
  if (windows && !entry && !/\.exe$/i.test(command)) return { error: 'cli_unsupported' };
  const search = (windows ? windowsEnv(env, 'PATH') : env.PATH) ?? '';
  const directories = search.split(paths.delimiter).filter(isAbsolute);
  const candidates = absolute ? [command] : directories.map(dir => paths.join(dir, command));
  for (const invocationPath of candidates) {
    try {
      const file = await fs.realpath(invocationPath);
      const metadata = await fs.stat(file);
      if (!metadata.isFile() || (windows && !entry && !file.toLowerCase().endsWith('.exe'))) continue;
      await fs.access(file, windows || entry ? constants.R_OK : constants.X_OK);
      return { command: {
        executable: entry ? node : invocationPath, prefixArgs: entry ? [invocationPath] : [], invocationPath,
        identity: JSON.stringify([invocationPath, file, metadata.dev, metadata.ino, metadata.size, metadata.mtimeMs]),
      } };
    } catch (error) {
      if (errno(error) === 'EACCES' && absolute) return { error: 'cli_unsupported' };
    }
  }
  if (windows && !override) {
    for (const directory of directories) {
      if (await fs.stat(paths.join(directory, 't3.cmd')).then(item => item.isFile(), () => false)) return { error: 'cli_unsupported' };
    }
  }
  return { error: 'cli_not_found' };
}

function windowsEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return env[name] ?? Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
}

function errno(error: unknown): unknown {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
}

const budgets = {
  probe: { timeout: 3000, maxBuffer: 64 * 1024 },
  read: { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 },
  send: { timeout: 15_000, maxBuffer: 1024 * 1024 },
};
export type ProcessResult =
  | { outcome: 'ok'; stdout: string }
  | { outcome: 'not-started' | 'indeterminate'; stderr: string };

export function runT3(command: ResolvedT3Cli, args: readonly string[], options: {
  cwd: string; env: NodeJS.ProcessEnv; kind: keyof typeof budgets; stdin?: string; signal?: AbortSignal;
}): Promise<ProcessResult> {
  return new Promise(resolve => {
    if (options.signal?.aborted) {
      resolve({ outcome: 'not-started', stderr: '' });
      return;
    }
    let spawned = false;
    let stdinFailed = false;
    const settings = budgets[options.kind];
    const child = execFile(command.executable, [...command.prefixArgs, ...args], {
      ...settings, cwd: options.cwd, env: options.env, signal: options.signal,
      shell: false, windowsHide: true, killSignal: 'SIGKILL',
    }, (error, stdout, stderr) => {
      if (!error && !stdinFailed) resolve({ outcome: 'ok', stdout });
      else resolve({ outcome: !spawned && (errno(error) === 'ENOENT' || errno(error) === 'EACCES')
        ? 'not-started' : 'indeterminate', stderr });
    });
    child.once('spawn', () => { spawned = true; });
    child.stdin?.on('error', () => { stdinFailed = true; });
    child.stdin?.end(options.stdin === undefined ? undefined : Buffer.from(options.stdin, 'utf8'));
  });
}

type Probe = { version: string } | { error: 'cli_unsupported' };
export class T3Cli {
  private probe?: { key: string; expires: number; result: Promise<Probe> };

  constructor(readonly config: T3Config) {}

  async command(): Promise<{ command: ResolvedT3Cli; version: string } | Exclude<CliResolution, { command: ResolvedT3Cli }>> {
    const resolved = await resolveT3Cli({ env: this.config.env });
    if ('error' in resolved) return resolved;
    const { command } = resolved;
    if (this.probe?.key !== command.identity || this.probe.expires <= Date.now()) {
      this.probe = { key: command.identity, expires: Date.now() + 60_000, result: this.check(command) };
    }
    const checked = await this.probe.result;
    return 'error' in checked ? checked : { command, version: checked.version };
  }

  private async check(command: ResolvedT3Cli): Promise<Probe> {
    const options = { cwd: this.config.serviceRoot, env: this.config.env, kind: 'probe' as const };
    const [version, list, show, send] = await Promise.all([
      runT3(command, ['--version'], options),
      runT3(command, ['thread', 'list', '--help'], options),
      runT3(command, ['thread', 'show', '--help'], options),
      runT3(command, ['thread', 'send', '--help'], options),
    ]);
    const versionText = version.outcome === 'ok' && /^(?:T3(?: Code)?\s+)?v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/i.exec(version.stdout.trim())?.[1];
    if (!versionText || list.outcome !== 'ok' || show.outcome !== 'ok' || send.outcome !== 'ok'
      || !['--project', '--json'].every(flag => list.stdout.includes(flag))
      || !['--messages', '--json'].every(flag => show.stdout.includes(flag))
      || !send.stdout.includes('--json') || !/\b(queue|busy thread)\b/i.test(send.stdout)
      || this.config.baseDir && ![list, show, send].every(item => item.stdout.includes('--base-dir'))) {
      return { error: 'cli_unsupported' };
    }
    return { version: versionText };
  }

  run(command: ResolvedT3Cli, args: string[], cwd: string, options: { kind: 'read' | 'send'; signal?: AbortSignal; stdin?: string }) {
    const { env, baseDir } = this.config;
    return runT3(command, baseDir ? [...args, '--base-dir', baseDir] : args, { ...options, cwd, env });
  }
}
