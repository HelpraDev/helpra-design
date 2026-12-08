import { execFile } from 'node:child_process';
import path from 'node:path';
import { DesignError } from '../../../contracts/design-error.js';
import type { GitSyncError } from '../../../contracts/external-integrations.js';
import { definitivePushRefusal, GitPushRefused } from './push-result.js';

const maxOutput = 12 * 1024 * 1024;
const timeout = 45_000;

function gitError(stderr: string, failure: unknown): GitSyncError {
  if (typeof failure === 'object' && failure && 'code' in failure && failure.code === 'ENOENT') return 'git_unavailable';
  if (/protected branch|GH006|GH013|protected ref/iu.test(stderr)) return 'git_branch_protected';
  if (/authentication failed|returned error: 401|terminal prompts disabled/iu.test(stderr)) return 'git_credentials';
  if (/write access .* not granted|returned error: 403|permission denied/iu.test(stderr)) return 'git_read_only';
  if (/stale info|non-fast-forward|cannot lock ref.*expected/iu.test(stderr)) return 'git_non_fast_forward_conflict';
  if (/hook declined|remote rejected/iu.test(stderr)) return 'git_push_rejected';
  return 'integration_network_unavailable';
}

export function syncError(code: GitSyncError): DesignError {
  if (code === 'git_import_budget') return new DesignError(code, 'The Git snapshot exceeds the import size limit.');
  return new DesignError(code, 'Git synchronization could not complete.');
}

export class GitProcess {
  private readonly env: NodeJS.ProcessEnv;
  constructor(private readonly directory: string, readonly signal: AbortSignal) {
    const config = path.join(directory, 'empty-config');
    this.env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LANG: 'C', LC_ALL: 'C',
      GIT_CONFIG_GLOBAL: config, GIT_CONFIG_SYSTEM: config, GIT_CONFIG_NOSYSTEM: '1',
      GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: 'https',
    };
  }

  bytes(args: readonly string[], options: {
    input?: Uint8Array | string; env?: NodeJS.ProcessEnv; buffer?: number; ok?: number[]; pushRef?: string;
  } = {}): Promise<{ stdout: Buffer; code: number }> {
    const flags = ['-c', 'core.hooksPath=' + path.join(this.directory, 'no-hooks'), '-c', 'core.fsmonitor=false',
      '-c', 'core.attributesFile=' + path.join(this.directory, 'empty-config'), '-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];
    return new Promise((resolve, reject) => {
      if (this.signal.aborted && options.pushRef) {
        const failure = syncError('integration_network_unavailable');
        reject(new GitPushRefused(failure.code, failure.message));
        return;
      }
      let spawned = false;
      const process = execFile('git', [...flags, ...args], { cwd: this.directory, timeout, signal: this.signal,
        env: { ...this.env, ...options.env }, windowsHide: true, maxBuffer: options.buffer ?? maxOutput,
        encoding: 'buffer',
      }, (error, stdout, stderr) => {
        const code = error ? error.code : 0;
        if (typeof code === 'number' && (code === 0 || options.ok?.includes(code))) {
          resolve({ stdout, code });
        } else {
          // Child argv, environment and provider output never cross this boundary.
          const output = stdout.toString('utf8');
          const diagnostics = stderr.toString('utf8');
          const failure = syncError(gitError(diagnostics + '\n' + output, error));
          const refused = options.pushRef &&
            (!spawned || typeof code === 'number' && !error?.killed && !error?.signal &&
              definitivePushRefusal(output, diagnostics, options.pushRef, failure.code));
          reject(refused ? new GitPushRefused(failure.code, failure.message) : failure);
        }
      });
      process.once('spawn', () => { spawned = true; });
      process.stdin?.on('error', () => undefined);
      process.stdin?.end(options.input);
    });
  }

  async text(args: readonly string[], options?: Parameters<GitProcess['bytes']>[1]): Promise<string> {
    return (await this.bytes(args, options)).stdout.toString('utf8').trim();
  }
}
