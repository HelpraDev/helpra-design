import { readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DesignError } from '../../contracts/common.js';
import { AGENT_SKILL_FILES } from '../../guide/guide.constants.js';
import { normalizeGuideText } from '../../guide/guide-text.js';
import {
  hasCode, maxSkillBytes, readSkillFile, sameSkill, SkillDirectoryTree, UnsafeSkillPath,
  type SkillLocation, type SkillSnapshot,
} from './agent-skill-paths.js';
import { changeSkillBundle, SkillMutationFailed } from './agent-skill-transaction.js';

export const agentNames = ['agents', 'claude', 'codex', 'antigravity'] as const;
export type SkillAgent = (typeof agentNames)[number];
const agentDirectories: Record<SkillAgent, readonly string[]> = {
  agents: ['.agents'],
  claude: ['.claude'],
  codex: ['.codex'],
  antigravity: ['.gemini', 'antigravity'],
};
const skillDirectory = ['skills', 'helpra-design'];
const bundled = new URL('../../../skills/helpra-design/', import.meta.url);
const marker = '<!-- helpra-design-skill:managed -->';
const frontmatter = /^---\r?\n[\s\S]+?\r?\n---\r?\n/;
type SkillPath = (typeof AGENT_SKILL_FILES)[number];
type SkillMember = { relative: SkillPath; desired: Buffer };
type ManagedFile = { status: 'installed' | 'outdated'; snapshot: SkillSnapshot };
type Conflict = { status: 'unmanaged' | 'unsafe path' };
type SkillFile = ManagedFile | Conflict | { status: 'not installed' };
type SkillStatus = SkillFile['status'] | 'partial installation' | 'could not access skill files' | 'could not restore skill bundle';
type SkillOutcome = SkillStatus | 'up-to-date' | 'updated' | 'removed';
type SkillResult = { agent: SkillAgent; detected: boolean; status: SkillOutcome; detail?: string; retainedPaths?: readonly string[] };
type SkillAction = 'status' | 'install' | 'uninstall';
const notInstalled = { status: 'not installed' } as const;

export function skillOperationFailed(result: SkillResult): boolean {
  return ['unmanaged', 'unsafe path', 'could not access skill files', 'could not restore skill bundle'].includes(result.status);
}

function unsafePath(error: unknown): boolean {
  return error instanceof UnsafeSkillPath || hasCode(error, 'ELOOP', 'ENOTDIR');
}

function markerOffset(text: string, relative: SkillPath): number | undefined {
  return relative === 'SKILL.md' ? frontmatter.exec(text)?.[0].length : 0;
}

function memberLocation(
  tree: SkillDirectoryTree, base: readonly string[], member: SkillMember, create = false,
): SkillLocation | undefined {
  const parts = member.relative.split('/');
  const name = parts.pop();
  const directory = tree.find([...base, ...skillDirectory, ...parts], create);
  return directory && name ? { directory, name } : undefined;
}

function inspectMember(tree: SkillDirectoryTree, base: readonly string[], member: SkillMember): SkillFile {
  try {
    const location = memberLocation(tree, base, member);
    if (!location) return notInstalled;
    const current = readSkillFile(location);
    if (!current) return notInstalled;
    if (!current.bytes) return { status: 'unmanaged' };
    const contents = current.bytes.toString('utf8');
    const offset = markerOffset(contents, member.relative);
    const markerLine = offset === undefined ? undefined : contents.slice(offset).split(/\r?\n/, 1)[0];
    if (markerLine !== marker) return { status: 'unmanaged' };
    return {
      status: current.bytes.equals(member.desired) ? 'installed' : 'outdated',
      snapshot: { identity: current.identity, bytes: current.bytes },
    };
  } catch (error) {
    if (unsafePath(error)) return { status: 'unsafe path' };
    throw error;
  }
}

type MemberState = { member: SkillMember; file: SkillFile };

function mutateBundle(
  tree: SkillDirectoryTree, base: readonly string[], files: MemberState[], install: boolean,
): string[] {
  const shouldChange = ({ file }: MemberState) => install ? file.status !== 'installed' : 'snapshot' in file;
  const changes = files.filter(shouldChange).map(({ member, file }) => {
    const target = memberLocation(tree, base, member, install);
    if (!target) throw new UnsafeSkillPath();
    return {
      target, before: 'snapshot' in file ? file.snapshot : undefined,
      desired: install ? member.desired : undefined,
    };
  });
  return changeSkillBundle(changes, () => {
    for (const state of files) {
      if (shouldChange(state)) continue;
      const current = inspectMember(tree, base, state.member);
      const previous = state.file;
      if (current.status !== previous.status ||
        ('snapshot' in previous && !sameSkill('snapshot' in current ? current.snapshot : undefined, previous.snapshot))) {
        throw new UnsafeSkillPath();
      }
    }
  });
}

function removeEmptyBundleDirectories(tree: SkillDirectoryTree, home: string, base: readonly string[]): string[] {
  const retained: string[] = [];
  for (const segments of [[...base, ...skillDirectory, 'references'], [...base, ...skillDirectory]]) {
    try { tree.find(segments)?.removeEmpty(); }
    catch { retained.push(path.join(home, ...segments)); }
  }
  return retained;
}

function runForAgent(
  home: string, agent: SkillAgent, bundle: SkillMember[], action: SkillAction, auto: boolean,
): SkillResult {
  const tree = new SkillDirectoryTree(home);
  const base = agentDirectories[agent];
  let detected = false;
  const result = (status: SkillOutcome, detail?: string, retainedPaths?: readonly string[]): SkillResult =>
    ({ agent, detected, status, detail, retainedPaths });
  try {
    detected = Boolean(tree.find(base));
    if (!detected && (action !== 'install' || auto)) return result('not installed');
    const files = bundle.map(member => ({ member, file: inspectMember(tree, base, member) }));
    const conflict = files.find(({ file }) => file.status === 'unsafe path' || file.status === 'unmanaged');
    if (conflict) return result(conflict.file.status, conflict.member.relative);
    const missing = files.filter(({ file }) => file.status === 'not installed').length;
    const empty = missing === files.length;
    const complete = files.every(({ file }) => file.status === 'installed');
    if (action === 'status') {
      if (empty) return result('not installed');
      if (missing) return result('partial installation');
      if (complete) return result('installed');
      return result('outdated', files.some(({ file }) => file.status === 'installed') ? 'partial update' : undefined);
    }
    if (action === 'install') {
      if (complete) return result('up-to-date');
      return result(empty ? 'installed' : 'updated', undefined, mutateBundle(tree, base, files, true));
    }
    const warnings = empty ? [] : mutateBundle(tree, base, files, false);
    return result(empty ? 'not installed' : 'removed', undefined, [...warnings, ...removeEmptyBundleDirectories(tree, home, base)]);
  } catch (error) {
    const mutation = error instanceof SkillMutationFailed ? error : undefined;
    if (mutation?.restoreFailed) return result('could not restore skill bundle', undefined, mutation.retainedPaths);
    const cause = mutation ? mutation.cause : error;
    if (unsafePath(cause)) return result('unsafe path', undefined, mutation?.retainedPaths);
    const detail = hasCode(cause, 'EACCES', 'EPERM', 'EROFS') ? 'check permissions for the agent skills directory' : undefined;
    return result('could not access skill files', detail, mutation?.retainedPaths);
  }
}

async function loadMember(relative: SkillPath): Promise<SkillMember> {
  const raw = await readFile(new URL(relative, bundled), 'utf8').catch(() => {
    throw new DesignError('service_unavailable', 'The bundled Helpra Design skill could not be read.');
  });
  const text = normalizeGuideText(raw);
  const offset = markerOffset(text, relative);
  if (offset === undefined || !text.trim() || Buffer.byteLength(text) + marker.length + 1 > maxSkillBytes) {
    throw new DesignError('service_unavailable', 'The bundled Helpra Design skill is invalid.');
  }
  return { relative, desired: Buffer.from(`${text.slice(0, offset)}${marker}\n${text.slice(offset)}`) };
}

export async function runAgentSkills(action: SkillAction, selection?: readonly SkillAgent[]): Promise<SkillResult[]> {
  const [home, bundle] = await Promise.all([realpath(os.homedir()), Promise.all(AGENT_SKILL_FILES.map(loadMember))]);
  const results = (selection ?? agentNames).map(agent => runForAgent(home, agent, bundle, action, !selection));
  return selection || action === 'status' ? results : results.filter(result => result.detected || skillOperationFailed(result));
}
