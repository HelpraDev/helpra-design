import { publicGitOptions } from './public-git.js';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ProjectReadBudget } from '../contracts/project-read.types.js';
import { DesignError } from '../contracts/common.js';
import { assertRelativePath, isMissing, resolveProjectPath } from './paths.js';

const execute = promisify(execFile);
const GIT_OPTIONS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'protocol.ssh.allow=always', '-c', 'protocol.file.allow=always'];
function gitEnvironment(): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? process.env.Path, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK, LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
}
export async function git(args: string[], timeout = 15_000, env: NodeJS.ProcessEnv = {}): Promise<string> {
  const result = await execute('git', [...GIT_OPTIONS, ...args], { env: { ...gitEnvironment(), ...env }, windowsHide: true, timeout, maxBuffer: 1024 * 1024 });
  return result.stdout.trim();
}

const GIT_CACHE_MAX = 256;
const GIT_RACY_NS = 200_000_000n;
const GIT_META_MAX_BYTES = 64 * 1024;
const GIT_CONFIG_MAX_BYTES = 256 * 1024;
const MAX_SYMREF_DEPTH = 8;

interface GitMeta {
  gitRoot?: string;
  gitCommit?: string;
  designSubdir?: string;
}

interface GitRepoMeta extends GitMeta {
  branch?: string;
  remote?: string;
}

interface CachedGitEntry<T> {
  fingerprint: string;
  value: T;
}

const gitInspectCache = new Map<string, CachedGitEntry<GitMeta>>();
const gitRepoInspectCache = new Map<string, CachedGitEntry<GitRepoMeta>>();

function rememberGit<T>(cache: Map<string, CachedGitEntry<T>>, key: string, entry: CachedGitEntry<T>): void {
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > GIT_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

async function statStamp(filename: string, nowNs: bigint): Promise<{ stamp: string; racy: boolean }> {
  try {
    const s = await lstat(filename, { bigint: true });
    if (s.isSymbolicLink() || !s.isFile()) return { stamp: 'err', racy: true };
    const racy = nowNs - s.mtimeNs <= GIT_RACY_NS || nowNs - s.ctimeNs <= GIT_RACY_NS;
    return { stamp: `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`, racy };
  } catch (error) {
    if (isMissing(error)) return { stamp: 'missing', racy: false };
    return { stamp: 'err', racy: true };
  }
}

type SmallFileRead =
  | { readonly kind: 'ok'; readonly text: string; readonly stamp: string; readonly racy: boolean }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unsupported' };

async function readSmallGitFile(filename: string, nowNs: bigint, maxBytes = GIT_META_MAX_BYTES): Promise<SmallFileRead> {
  let handle;
  try {
    handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (isMissing(error)) return { kind: 'missing' };
    return { kind: 'unsupported' };
  }
  try {
    const s = await handle.stat({ bigint: true });
    if (!s.isFile() || s.size > BigInt(maxBytes)) return { kind: 'unsupported' };
    const size = Number(s.size);
    const buf = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(buf, offset, size - offset, offset);
      if (!bytesRead) return { kind: 'unsupported' };
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (after.size !== s.size || after.mtimeNs !== s.mtimeNs || after.ctimeNs !== s.ctimeNs) return { kind: 'unsupported' };
    const racy = nowNs - s.mtimeNs <= GIT_RACY_NS || nowNs - s.ctimeNs <= GIT_RACY_NS;
    return { kind: 'ok', text: buf.toString('utf8'), stamp: `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`, racy };
  } catch {
    return { kind: 'unsupported' };
  } finally {
    await handle.close();
  }
}

function isSafeRefPath(refRel: string): boolean {
  if (!refRel || refRel.startsWith('/') || refRel.includes('\\') || refRel.includes('\0')) return false;
  return !refRel.split('/').some((part) => !part || part === '.' || part === '..');
}

async function findGitDirectories(designRoot: string): Promise<{ gitDir: string; commonDir: string } | null | undefined> {
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  let dir = designRoot;
  while (true) {
    const dotGit = path.join(dir, '.git');
    try {
      const s = await lstat(dotGit);
      if (s.isDirectory()) {
        return { gitDir: dotGit, commonDir: dotGit };
      }
      if (s.isFile()) {
        const gitFile = await readSmallGitFile(dotGit, nowNs, 8192);
        if (gitFile.kind !== 'ok') return undefined;
        const match = /^gitdir:\s*(.+)$/i.exec(gitFile.text.trim());
        if (!match?.[1]) return undefined;
        const gitDir = path.resolve(dir, match[1].trim());
        let commonDir = gitDir;
        const commonFile = await readSmallGitFile(path.join(gitDir, 'commondir'), nowNs, 8192);
        if (commonFile.kind === 'unsupported') return undefined;
        if (commonFile.kind === 'ok' && commonFile.text.trim()) {
          commonDir = path.resolve(gitDir, commonFile.text.trim());
        }
        return { gitDir, commonDir };
      }
      return undefined;
    } catch (error) {
      if (!isMissing(error)) return undefined;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

const UNSUPPORTED_GIT_CONFIG_DIRECTIVE = /^\s*(?:\[include(?:If\b[^\]]*)?\]|refStorage\s*=)/im;

async function gitStateFingerprint(
  dirs: { gitDir: string; commonDir: string },
): Promise<{ fingerprint: string; racy: boolean } | undefined> {
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  // Non-standard reftable ref storage falls back to Git's authoritative path.
  try {
    await lstat(path.join(dirs.commonDir, 'reftable'));
    return undefined;
  } catch (error) {
    if (!isMissing(error)) return undefined;
  }

  const headRead = await readSmallGitFile(path.join(dirs.gitDir, 'HEAD'), nowNs);
  if (headRead.kind !== 'ok') return undefined;
  const parts: string[] = [dirs.gitDir, dirs.commonDir, headRead.stamp, headRead.text.trim()];
  let racy = headRead.racy;

  const packed = await statStamp(path.join(dirs.commonDir, 'packed-refs'), nowNs);
  if (packed.stamp === 'err') return undefined;
  racy ||= packed.racy;
  parts.push(`packed:${packed.stamp}`);

  // Follow full symbolic ref chain (not just 1 hop) with cycle and depth guards.
  let currentText = headRead.text.trim();
  const seenRefs = new Set<string>();
  for (let depth = 0; depth < MAX_SYMREF_DEPTH; depth++) {
    const refMatch = /^ref:\s*(.+)$/.exec(currentText);
    if (!refMatch?.[1]) break;
    const refRel = refMatch[1].trim();
    if (!isSafeRefPath(refRel) || seenRefs.has(refRel)) return undefined;
    seenRefs.add(refRel);

    const localRef = await readSmallGitFile(path.join(dirs.gitDir, refRel), nowNs);
    if (localRef.kind === 'unsupported') return undefined;
    parts.push(`lref:${refRel}:${localRef.kind === 'ok' ? localRef.stamp : 'missing'}`);
    if (localRef.kind === 'ok') racy ||= localRef.racy;

    let resolvedText: string | undefined = localRef.kind === 'ok' ? localRef.text.trim() : undefined;
    if (dirs.commonDir !== dirs.gitDir) {
      const commonRef = await readSmallGitFile(path.join(dirs.commonDir, refRel), nowNs);
      if (commonRef.kind === 'unsupported') return undefined;
      parts.push(`cref:${refRel}:${commonRef.kind === 'ok' ? commonRef.stamp : 'missing'}`);
      if (commonRef.kind === 'ok') {
        racy ||= commonRef.racy;
        resolvedText ??= commonRef.text.trim();
      }
    }
    if (!resolvedText) {
      // Packed ref (or unborn branch); packed-refs stamp already guards it.
      break;
    }
    currentText = resolvedText;
    if (depth === MAX_SYMREF_DEPTH - 1 && /^ref:\s*/.test(currentText)) return undefined;
  }

  // Always include config and config.worktree (e.g. core.bare, core.worktree, remotes)
  // and fall back to Git's authoritative path on [include]/[includeIf] or refStorage.
  const [commonCfg, worktreeCfg] = await Promise.all([
    readSmallGitFile(path.join(dirs.commonDir, 'config'), nowNs, GIT_CONFIG_MAX_BYTES),
    readSmallGitFile(path.join(dirs.gitDir, 'config.worktree'), nowNs, GIT_CONFIG_MAX_BYTES),
  ]);
  if (commonCfg.kind === 'unsupported' || worktreeCfg.kind === 'unsupported') return undefined;
  if (commonCfg.kind === 'ok') {
    if (UNSUPPORTED_GIT_CONFIG_DIRECTIVE.test(commonCfg.text)) return undefined;
    racy ||= commonCfg.racy;
  }
  if (worktreeCfg.kind === 'ok') {
    if (UNSUPPORTED_GIT_CONFIG_DIRECTIVE.test(worktreeCfg.text)) return undefined;
    racy ||= worktreeCfg.racy;
  }
  parts.push(
    `cfg:${commonCfg.kind === 'ok' ? commonCfg.stamp : 'missing'}`,
    `wtcfg:${worktreeCfg.kind === 'ok' ? worktreeCfg.stamp : 'missing'}`,
  );

  return { fingerprint: parts.join('|'), racy };
}

/** Inspects Git metadata without changing the checkout or substituting it for source revisions. */
export async function inspectGit(root: string, budget?: ProjectReadBudget): Promise<GitMeta> {
  const designRoot = await realpath(root);
  const dirs = await findGitDirectories(designRoot);
  if (dirs === null) {
    budget?.check();
    return {};
  }
  const state = dirs ? await gitStateFingerprint(dirs) : undefined;
  if (state && !state.racy) {
    const cached = gitInspectCache.get(designRoot);
    if (cached && cached.fingerprint === state.fingerprint) {
      budget?.check();
      return { ...cached.value };
    }
  }
  let gitRoot: string;
  try { gitRoot = await realpath(await git(['-C', designRoot, 'rev-parse', '--show-toplevel'], Math.min(15_000, budget?.timeLeft() ?? 15_000))); }
  catch {
    gitInspectCache.delete(designRoot);
    budget?.check();
    return {};
  }
  let gitCommit: string | undefined;
  try { gitCommit = await git(['-C', designRoot, 'rev-parse', '--verify', 'HEAD'], Math.min(15_000, budget?.timeLeft() ?? 15_000)); }
  catch { /* An initialized repository can legitimately have no commit. */ }
  budget?.check();
  const designSubdir = path.relative(gitRoot, designRoot).split(path.sep).join('/');
  const result: GitMeta = { gitRoot, ...(gitCommit ? { gitCommit } : {}), ...(designSubdir ? { designSubdir } : {}) };
  if (state && !state.racy) rememberGit(gitInspectCache, designRoot, { fingerprint: state.fingerprint, value: result });
  return { ...result };
}

export async function inspectGitRepository(root: string, budget?: ProjectReadBudget): Promise<GitRepoMeta> {
  const designRoot = await realpath(root);
  const dirs = await findGitDirectories(designRoot);
  if (dirs === null) {
    budget?.check();
    return {};
  }
  const state = dirs ? await gitStateFingerprint(dirs) : undefined;
  if (state && !state.racy) {
    const cached = gitRepoInspectCache.get(designRoot);
    if (cached && cached.fingerprint === state.fingerprint) {
      budget?.check();
      return { ...cached.value };
    }
  }
  const base = await inspectGit(designRoot, budget);
  if (!base.gitRoot) {
    gitRepoInspectCache.delete(designRoot);
    return base;
  }
  let branch: string | undefined;
  try {
    const rawBranch = await git(['-C', designRoot, 'rev-parse', '--abbrev-ref', 'HEAD'], Math.min(15_000, budget?.timeLeft() ?? 15_000));
    if (rawBranch && rawBranch !== 'HEAD') branch = rawBranch;
  } catch { /* Detached HEAD or unborn branch. */ }
  let remote: string | undefined;
  try {
    const rawRemote = await git(['-C', designRoot, 'config', '--get', 'remote.origin.url'], Math.min(15_000, budget?.timeLeft() ?? 15_000));
    if (rawRemote) remote = rawRemote;
  } catch { /* Repository may have no origin remote. */ }
  const result: GitRepoMeta = { ...base, ...(branch ? { branch } : {}), ...(remote ? { remote } : {}) };
  if (state && !state.racy) rememberGit(gitRepoInspectCache, designRoot, { fingerprint: state.fingerprint, value: result });
  return { ...result };
}

function hasInvalidGitCharacters(value: string): boolean {
  return Array.from(value).some(character => {
    const code = character.charCodeAt(0);
    return code <= 0x20 || code === 0x7f;
  });
}

function validateRepository(repository: string): void {
  if (!repository || repository.startsWith('-') || hasInvalidGitCharacters(repository)) throw new DesignError('invalid_input', 'A repository URL or absolute local path is required');
  if (path.isAbsolute(repository)) return;
  if (/^[A-Za-z0-9_.-]+@[A-Za-z0-9.-]+:[A-Za-z0-9_./-]+$/.test(repository)) return;
  let url: URL;
  try { url = new URL(repository); } catch { throw new DesignError('invalid_input', 'Repository address is invalid'); }
  if (!['https:', 'ssh:', 'file:'].includes(url.protocol) || url.password || url.search || url.hash || (url.protocol === 'https:' && url.username)) throw new DesignError('invalid_input', 'Repository protocol or embedded credentials are unsupported');
  if (url.protocol === 'file:' && url.hostname && url.hostname !== 'localhost') throw new DesignError('invalid_input', 'A file repository must be local');
}

async function credentialHelperOptions(): Promise<string[]> {
  const env = gitEnvironment();
  delete env.GIT_CONFIG_GLOBAL;
  delete env.GIT_CONFIG_NOSYSTEM;
  const helpers: string[] = [];
  for (const scope of ['--system', '--global']) {
    try {
      const result = await execute('git', ['config', scope, '--null', '--get-all', 'credential.helper'], { env, timeout: 15_000, maxBuffer: 64 * 1024 });
      helpers.push(...result.stdout.split('\0').slice(0, -1));
    } catch (error) {
      if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 1)) throw new DesignError('service_unavailable', 'Configured Git credential helpers could not be read');
    }
  }
  return helpers.flatMap((helper) => ['-c', `credential.helper=${helper}`]);
}

/** Called only for an explicit trusted-local clone operation; never installs or builds imported code. */
export async function cloneRepository(input: { repository: string; destination: string; branch?: string; designSubdir?: string }, options: { portable?: boolean } = {}): Promise<string> {
  validateRepository(input.repository);
  if (!path.isAbsolute(input.destination) || input.destination === path.parse(input.destination).root) throw new DesignError('invalid_input', 'Clone destination must be an absolute directory');
  if (input.branch) {
    if (input.branch.startsWith('-') || hasInvalidGitCharacters(input.branch)) throw new DesignError('invalid_input', 'Branch name is invalid');
    try { await git(['check-ref-format', '--branch', input.branch]); } catch { throw new DesignError('invalid_input', 'Branch name is invalid'); }
  }
  if (input.designSubdir) assertRelativePath(input.designSubdir);
  const destination = path.resolve(input.destination);
  const filesystemRoot = path.parse(destination).root;
  const relative = path.relative(filesystemRoot, destination).split(path.sep).join('/');
  await resolveProjectPath(filesystemRoot, relative, { internal: true });
  try {
    const stat = await lstat(destination);
    if (!stat.isDirectory() || (await readdir(destination)).length) throw new DesignError('source_conflict', 'Clone destination must be absent or empty');
  } catch (error) { if (!isMissing(error)) throw error; }
  await mkdir(path.dirname(destination), { recursive: true });
  await resolveProjectPath(filesystemRoot, relative, { internal: true });
  const remote = options.portable ? await publicGitOptions(input.repository) : undefined;
  const gitOptions = remote ? ['-c', 'protocol.file.allow=never', ...remote.args] : await credentialHelperOptions();
  const args = [...gitOptions, 'clone', '--no-recurse-submodules', ...(input.branch ? ['--branch', input.branch] : []), '--', input.repository, destination];
  try { await git(args, 120_000, remote?.env); } catch { throw new DesignError('service_unavailable', 'Repository clone failed; check repository access and destination'); }
  const root = await realpath(destination);
  if (options.portable) {
    const files = (await git(['-C', root, 'ls-files', '-z', '--stage'])).split('\0').filter(Boolean);
    for (const entry of files) {
      const row = /^(100644|100755) [a-f0-9]{40,64} 0\t(.*)$/s.exec(entry);
      const name = row?.[2];
      if (!name || name.split('/').some(part => ['.system', '.git', 'node_modules'].includes(part.toLowerCase()))) {
        throw new DesignError('forbidden_path', 'Portable Git projects cannot contain private state, symlinks or submodules');
      }
      assertRelativePath(name);
    }
  }
  const result = input.designSubdir ? await resolveProjectPath(root, input.designSubdir) : root;
  if (!(await lstat(result)).isDirectory()) throw new DesignError('invalid_input', 'Design subdirectory must be a directory');
  return result;
}

/** A published Git source must equal HEAD; private durable overlays remain untracked. */
export async function assertPublishedGitSource(root: string, sourcePaths: string[], expectedCommit: string): Promise<void> {
 if ((await inspectGit(root)).gitCommit !== expectedCommit) throw new DesignError('publication_invalid', 'Candidate Git HEAD differs');
 const output = await git(['-C', root, 'ls-tree', '-rz', 'HEAD', '--', '.']);
 const tracked = output.split('\0').filter(Boolean).map(entry => {
  const match = /^(100644|100755) blob [a-f0-9]{40}\t(.+)$/.exec(entry);
  if (!match?.[2]) throw new DesignError('publication_invalid', 'Git source contains a symlink or submodule');
  return match[2];
 });
 if (tracked.some(file => file === '.system' || file.startsWith('.system/') || file === 'exports' || file.startsWith('exports/')) || tracked.length !== sourcePaths.length || sourcePaths.some(file => !tracked.includes(file))) throw new DesignError('publication_invalid', 'Git source and portable tree members differ');
 try { await git(['-C', root, 'diff', '--quiet', '--no-ext-diff', '--no-textconv', 'HEAD', '--', '.']); }
 catch { throw new DesignError('publication_invalid', 'Published Git source has local changes'); }
}
