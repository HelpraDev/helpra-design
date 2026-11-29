import { publicGitOptions } from './public-git.js';
import { execFile } from 'node:child_process';
import { lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { devNull } from 'node:os';
import { promisify } from 'node:util';
import type { ProjectReadBudget } from '../contracts/project-read.types.js';
import { DesignError } from '../contracts/common.js';
import { assertRelativePath, isMissing, resolveProjectPath } from './paths.js';

const execute = promisify(execFile);
const GIT_OPTIONS = ['-c', `core.hooksPath=${devNull}`, '-c', 'core.fsmonitor=false', '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'protocol.ssh.allow=always', '-c', 'protocol.file.allow=always'];
function gitEnvironment(): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, SystemRoot: process.env.SystemRoot, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK, LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
}
export async function git(args: string[], timeout = 15_000, env: NodeJS.ProcessEnv = {}): Promise<string> {
  const result = await execute('git', [...GIT_OPTIONS, ...args], { env: { ...gitEnvironment(), ...env }, windowsHide: true, timeout, maxBuffer: 1024 * 1024 });
  return result.stdout.trim();
}

/** Inspects Git metadata without changing the checkout or substituting it for source revisions. */
export async function inspectGit(root: string, budget?: ProjectReadBudget): Promise<{ gitRoot?: string; gitCommit?: string; designSubdir?: string }> {
  const designRoot = await realpath(root);
  let gitRoot: string;
  try { gitRoot = await realpath(await git(['-C', designRoot, 'rev-parse', '--show-toplevel'], Math.min(15_000, budget?.timeLeft() ?? 15_000))); }
  catch (error) {
    budget?.check();
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return {};
    if (typeof error === 'object' && error !== null && 'stderr' in error && typeof error.stderr === 'string' && error.stderr.includes('not a git repository')) return {};
    throw new DesignError('service_unavailable', 'Git metadata could not be inspected');
  }
  let gitCommit: string | undefined;
  try { gitCommit = await git(['-C', designRoot, 'rev-parse', '--verify', 'HEAD'], Math.min(15_000, budget?.timeLeft() ?? 15_000)); }
  catch { /* An initialized repository can legitimately have no commit. */ }
  budget?.check();
  const designSubdir = path.relative(gitRoot, designRoot).split(path.sep).join('/');
  return { gitRoot, ...(gitCommit ? { gitCommit } : {}), ...(designSubdir ? { designSubdir } : {}) };
}

export async function inspectGitRepository(root: string, budget?: ProjectReadBudget): Promise<{ gitRoot?: string; gitCommit?: string; branch?: string; remote?: string; designSubdir?: string }> {
  const base = await inspectGit(root, budget);
  if (!base.gitRoot) return base;
  const designRoot = await realpath(root);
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
  return { ...base, ...(branch ? { branch } : {}), ...(remote ? { remote } : {}) };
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
