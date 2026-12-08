import path from 'node:path';
import { open, realpath, stat } from 'node:fs/promises';
import type { AgentTarget } from '../../contracts/agent-providers.js';
import { t3ThreadRef } from '../../contracts/agent-providers.js';
import type { T3Detail, T3ListItem } from './t3code-schemas.js';

export function threadAvailable(item: T3ListItem | T3Detail): boolean {
  return !item.settled && item.relationshipToParent !== 'subagent' && !('archived' in item && item.archived);
}

export function t3Target(item: T3ListItem | T3Detail, instanceId: string, match: AgentTarget['project']['match'], locality: AgentTarget['environment']['locality']): AgentTarget {
  const label = displayText(item.title, 512) || item.threadId;
  const selectable = threadAvailable(item) && match !== 'unknown';
  return {
    providerId: 't3code', instanceId, targetRef: t3ThreadRef(item.threadId), label,
    project: { label: item.projectId.slice(0, 12), externalId: item.projectId, match },
    environment: { label: 'T3 Code', locality }, transport: 'local-cli',
    state: selectable ? statusOf(item) : 'unavailable', selectable,
    ...(!selectable ? { unavailableReason: 'target_unavailable' as const } : {}),
    ...('branch' in item && item.branch ? { branch: displayText(item.branch, 200) } : {}),
    capabilities: { mode: 'push', imageModes: locality === 'same-host' ? ['local-path', 'mcp-resource'] : ['mcp-resource'],
      idempotentDispatch: false, receiptLookup: false },
  };
}

function displayText(value: string, length: number) {
  return value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, length);
}

function statusOf(item: T3ListItem | T3Detail): AgentTarget['state'] {
  if (('pendingRequestCount' in item && item.pendingRequestCount > 0) || ['waiting', 'waiting_input'].includes(item.status)) return 'waiting-input';
  if (('activeRunId' in item && item.activeRunId) || ['queued', 'preparing', 'starting', 'running'].includes(item.status)) return 'busy';
  if (['idle', 'completed', 'failed', 'cancelled', 'interrupted', 'rolled_back'].includes(item.status)) return 'ready';
  return 'unknown';
}

function contains(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function smallText(filename: string) {
  const file = await open(filename, 'r');
  try {
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await file.read(buffer);
    return bytesRead < buffer.length ? buffer.toString('utf8', 0, bytesRead).trim() : '';
  } finally { await file.close(); }
}

// A linked worktree shares a Git common directory. Read only Git's pointer files.
async function gitCommonDirectory(directory: string): Promise<string | undefined> {
  for (let current = directory; ; current = path.dirname(current)) {
    const dotGit = path.join(current, '.git');
    const metadata = await stat(dotGit).catch(() => undefined);
    if (metadata?.isDirectory()) return realpath(dotGit).catch(() => undefined);
    if (metadata?.isFile()) {
      const pointer = /^gitdir: (.+)$/.exec(await smallText(dotGit).catch(() => ''))?.[1];
      if (!pointer) return undefined;
      const admin = path.resolve(current, pointer);
      const shared = await smallText(path.join(admin, 'commondir')).catch(() => '');
      return realpath(path.resolve(admin, shared)).catch(() => undefined);
    }
    if (current === path.dirname(current)) return undefined;
  }
}

export async function compatibleWorktree(root: string, worktree: string | null): Promise<boolean> {
  // The CLI resolved the registered cwd against its project root. A null worktree
  // denotes that project's checkout, so there is no second path to verify.
  if (worktree === null) return true;
  if (!path.isAbsolute(worktree)) return false;
  const actual = await realpath(worktree).catch(() => undefined);
  if (!actual) return false;
  if (contains(root, actual) || contains(actual, root)) return true;
  const [left, right] = await Promise.all([gitCommonDirectory(root), gitCommonDirectory(actual)]);
  return Boolean(left && right && path.relative(left, right) === '');
}
