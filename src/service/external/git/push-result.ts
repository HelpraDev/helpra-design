import { DesignError } from '../../../contracts/design-error.js';

export class GitPushRefused extends DesignError {}

export function pushRefStatus(stdout: string, ref: string) {
  for (const line of stdout.split('\n')) {
    const [flag, refs, summary] = line.split('\t');
    if (flag && refs?.slice(refs.lastIndexOf(':') + 1) === ref && summary) return { flag, summary };
  }
}

export function definitivePushRefusal(stdout: string, stderr: string, ref: string, code: string) {
  const status = pushRefStatus(stdout, ref);
  // An explicit per-ref rejection is a complete receive-pack decision.
  // Sideband text and "remote failed to report status" do not prove it.
  if (status?.flag === '!' && /^\[(?:remote )?rejected\](?: |$)/u.test(status.summary)) return true;
  if (status) return false;
  // Git emits these fatal diagnostics during ref discovery, before sending a
  // ref update. A failed receive-pack POST is reported as an RPC error instead.
  if (code === 'git_credentials') return /^fatal: (?:Authentication failed for |could not read (?:Username|Password) for )/mu.test(stderr);
  return code === 'git_read_only' &&
    /^fatal: unable to access [^\n]+: The requested URL returned error: 403\s*$/mu.test(stderr);
}
