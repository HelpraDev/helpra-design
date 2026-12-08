import { spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { z } from 'zod';
import { orcaCliCommandTimeoutMs } from '../../shared/orca-discovery-budget.js';
import type { AgentCommentDispatchPayload } from '../../embed/types.js';
import { DesignError } from '../../contracts/common.js';
import { prepareCommentEvidence, sweepCommentImages, type ReadSavedAttachment } from './comment-evidence.js';
import { formatCommentMarkdown } from './comment-markdown.js';
import { orcaRecipientArgs, type OrcaRecipient } from './orca-recipient.js';

export { readOrcaDesktop, type OrcaDesktop } from './orca-desktop.js';
export { discoverExternalOrca, discoverOrca, orcaTargetDiscoveryBudgetMs, readOrcaTargets,
  withOrcaDiscoveryDeadline, type OrcaDiscovery, type OrcaTargetLookup } from './orca-discovery.js';

export async function resolveOrcaCli(platform = process.platform, env = process.env): Promise<string | undefined> {
  const command = env.ORCA_CLI_COMMAND || (platform === 'win32' ? 'orca.exe' : platform === 'darwin' ? 'orca' : 'orca-ide');
  const candidates = path.isAbsolute(command) ? [command] : !/[\\/]/.test(command)
    ? (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean).map(directory => path.resolve(directory, command)) : [];
  if (platform === 'linux' && !env.ORCA_CLI_COMMAND) {
    const home = env.HOME ?? (env === process.env ? homedir() : '');
    const config = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)
      ? env.XDG_CONFIG_HOME : path.isAbsolute(home) ? path.join(home, '.config') : undefined;
    if (config) candidates.push(path.join(config, 'orca', 'linux-orca-cli-shim', 'orca'));
    if (path.isAbsolute(home)) candidates.push(path.join(home, '.local', 'bin', 'orca-ide'));
  }
  for (const candidate of candidates) {
    try {
      const executable = await realpath(candidate);
      if (platform === 'linux' && (/^\/(?:usr\/)?bin\/orca$/.test(executable) || candidate === '/usr/bin/orca')) continue;
      if (platform === 'win32' && !executable.toLowerCase().endsWith('.exe')) return undefined;
      await access(executable, constants.X_OK);
      // Keep the invocation path. Some installations provide a multicall symlink.
      return candidate;
    } catch { /* Continue only through candidates for the same executable name. */ }
  }
  return undefined;
}

const callerSessionVariables = new Set([
  'ORCA_AGENT_SESSION_ID', 'ORCA_AGENT_SESSION_SPAWN_TOKEN', 'ORCA_BOT_TOOLS_TOKEN',
  'ORCA_STRUCTURED_SESSION', 'ORCA_SESSION_ID', 'ORCA_DISPATCH_ID', 'ORCA_TASK_ID',
  'ORCA_CONSUMER_ID', 'ORCA_CONVERSATION_ID', 'ORCA_BOT_ID', 'ORCA_BOT_NAME',
  'ORCA_TERMINAL_HANDLE',
]);

export type OrcaCommand = (args: string[], signal?: AbortSignal, kind?: 'discovery') => Promise<unknown>;
export function orcaCommand(executable: string, environment = process.env): OrcaCommand {
  return async (args, signal, kind) => {
    // Delivery identifies itself as Helpra Design even when launched from an Orca agent session.
    const env = Object.fromEntries(Object.entries(environment).filter(([key]) =>
      !callerSessionVariables.has(process.platform === 'win32' ? key.toUpperCase() : key)));
    const ownedGroup = kind === 'discovery' && process.platform !== 'win32';
    const stdout = await runOrcaCli(executable, args, { env, signal, ownedGroup }).catch((error: unknown) => {
      if (error && typeof error === 'object' && 'stdout' in error && typeof error.stdout === 'string') {
        const failed = z.object({ ok: z.literal(false), error: z.object({ code: z.string() }) });
        const reply = failed.safeParse(JSON.parse(error.stdout || 'null'));
        if (reply.success && !/timeout|unavailable|retry|unknown/.test(reply.data.error.code)) {
          throw new DesignError('service_unavailable', 'Orca declined the comment delivery');
        }
      }
      throw error;
    });
    const envelope = z.object({ ok: z.literal(true), result: z.unknown() }).parse(JSON.parse(stdout));
    return envelope.result;
  };
}

function killOrcaCli(child: ChildProcess, ownedGroup: boolean) {
  if (ownedGroup && child.pid !== undefined) {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch { /* The owned group can already be gone. Try the child handle. */ }
  }
  child.kill('SIGKILL'); // Node treats an exited PID (ESRCH) as a no-op.
}

const orcaCliOutputLimit = 16 * 1024 * 1024;

function runOrcaCli(executable: string, args: string[], { env, signal, ownedGroup }: {
  env: NodeJS.ProcessEnv; signal?: AbortSignal; ownedGroup: boolean;
}): Promise<string> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { env, detached: ownedGroup, windowsHide: true });
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    const timer = setTimeout(() => stop(new Error('Orca CLI timed out')), orcaCliCommandTimeoutMs);

    function finish(error?: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      const output = Buffer.concat(stdout).toString('utf8');
      if (error) reject(Object.assign(error, { stdout: output }));
      else resolve(output);
    }
    function stop(error?: Error) {
      if (settled) return;
      try { killOrcaCli(child, ownedGroup); }
      catch (cause) { finish(new Error('Could not terminate the Orca CLI', { cause })); }
      child.stdout.destroy();
      child.stderr.destroy();
      finish(error);
    }
    function abort() { stop(new Error('Orca CLI cancelled', { cause: signal?.reason })); }

    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      stdout.push(chunk.subarray(0, orcaCliOutputLimit - stdoutBytes));
      stdoutBytes += chunk.length;
      if (stdoutBytes > orcaCliOutputLimit) stop(new Error('Orca CLI stdout exceeded its limit'));
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (settled) return;
      stderrBytes += chunk.length;
      if (stderrBytes > orcaCliOutputLimit) stop(new Error('Orca CLI stderr exceeded its limit'));
    });
    child.on('error', finish);
    child.once('close', (code, exitSignal) => {
      const error = code === 0 ? undefined : new Error('Orca CLI exited with ' + (exitSignal ?? code));
      if (ownedGroup) stop(error);
      else finish(error);
    });
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export function removeExpiredOrcaImages(directory: string): Promise<void> {
  return sweepCommentImages(directory, 'orca');
}

export async function sendToOrca(run: OrcaCommand, directory: string, target: OrcaRecipient, payload: AgentCommentDispatchPayload,
  readSavedAttachment?: ReadSavedAttachment, confirmCurrent?: () => Promise<void>,
): Promise<string | undefined> {
  return (await sendOrcaComment(run, directory, target, payload, readSavedAttachment, confirmCurrent)).messageId;
}

export async function sendOrcaComment(run: OrcaCommand, directory: string, target: OrcaRecipient, payload: AgentCommentDispatchPayload,
  readSavedAttachment?: ReadSavedAttachment, confirmCurrent?: () => Promise<void>,
) {
  const recipient = orcaRecipientArgs(target);
  const temporaryRoot = path.join(directory, 'tmp');
  await mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(path.join(temporaryRoot, 'comment-'));
  const filename = path.join(temp, 'comment.md');
  let evidence: Awaited<ReturnType<typeof prepareCommentEvidence>> | undefined;
  let sending = false;
  try {
    evidence = await prepareCommentEvidence(payload, directory, 'orca', 'same-host', readSavedAttachment);
    if (payload.canvasTask && evidence.summary.items.some(item => item.mode !== 'local-path')) {
      throw new DesignError('service_unavailable', 'The task images could not be saved on the agent device.');
    }
    await writeFile(filename, formatCommentMarkdown(payload, evidence.references), { flag: 'wx', mode: 0o600 });
    if (confirmCurrent) await confirmCurrent();
    sending = true;
    const subject = payload.canvasTask ? 'Helpra Design canvas task'
      : payload.commentPool ? 'Helpra Design comments' : 'Helpra Design comment';
    const result = await run(['orchestration', 'send', '--from', 'helpra-design', ...recipient, '--type', 'handoff', '--subject', subject, '--thread-id', payload.dispatchId, '--body-file', filename, '--json']);
    const receipt = z.object({ messageId: z.string().optional(), id: z.string().optional(), message: z.object({ id: z.string() }).optional() }).parse(result);
    return { messageId: receipt.messageId ?? receipt.message?.id ?? receipt.id, evidence: evidence.summary };
  } catch (error) {
    if (!sending || error instanceof DesignError) await evidence?.releaseRejected();
    throw error;
  } finally { evidence?.finish(); await rm(temp, { recursive: true, force: true }); }
}
