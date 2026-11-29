import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDemoProject, createWorkspaceService, type ProjectWorkspace } from '../../src/project/index.js';

const execute = promisify(execFile);
let directory: string;
let root: string;
let workspace: ProjectWorkspace;
async function git(...args: string[]): Promise<void> {
  await execute('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-C', root, ...args], {
    timeout: 15_000,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' },
  });
}
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'design-worktrees-'));
  root = path.join(directory, 'project');
  await createDemoProject(root);
  workspace = await createWorkspaceService({ stateDir: path.join(directory, 'state'), watch: false });
});
afterEach(async () => { await workspace.close(); await rm(directory, { recursive: true, force: true }); });
async function commitOwnedFixture(): Promise<void> {
  await git('init', '--initial-branch=fixture');
  await git('config', 'user.name', 'Project Test Fixture');
  await git('config', 'user.email', 'project-test@example.invalid');
  await git('add', 'design.manifest.json', 'design.lock.json', 'design-system', 'components', 'canvases', 'src', 'fixtures', 'assets');
  await git('commit', '-m', 'Create disposable project fixture');
}

describe('committed checkouts and actual Git worktrees', () => {
  it('opens a committed checkout, clones it, and keeps commit metadata out of registry state', async () => {
    await commitOwnedFixture();
    const first = await workspace.openProject({ rootPath: root });
    const clone = await workspace.cloneProject({ repository: root, destination: path.join(directory, 'clone') });
    expect(first.gitCommit).toMatch(/^[a-f0-9]{40}$/);
    expect(clone.gitCommit).toBe(first.gitCommit);
    expect(clone.projectId).toBe(first.projectId);
    expect(clone.workingCopyId).not.toBe(first.workingCopyId);
    const registry = JSON.parse(await readFile(path.join(directory, 'state/registry.json'), 'utf8')) as { entries: Record<string, unknown>[] };
    expect(registry.entries).toHaveLength(2);
    expect(registry.entries.every((entry) => !Object.hasOwn(entry, 'gitCommit'))).toBe(true);
  });

  it('registers a detached worktree separately and rejects a conflicting shared-component patch', async () => {
    const beforeGit = await workspace.openProject({ rootPath: root });
    await commitOwnedFixture();
    const secondRoot = path.join(directory, 'second-worktree');
    await git('worktree', 'add', '--detach', secondRoot, 'HEAD');
    expect(await readFile(path.join(secondRoot, '.git'), 'utf8')).toMatch(/^gitdir:/);
    const first = await workspace.openProject({ rootPath: root });
    const second = await workspace.openProject({ rootPath: secondRoot });
    expect(first.workingCopyId).toBe(beforeGit.workingCopyId);
    expect(second.projectId).toBe(first.projectId);
    expect(second.workingCopyId).not.toBe(first.workingCopyId);
    expect(second.gitCommit).toBe(first.gitCommit);
    expect(second.contentRevision).toBe(first.contentRevision);
    const filename = 'components/button/button.css';
    const initial = await workspace.readFile(first.workingCopyId, filename);
    const apply = (workingCopyId: string, operationId: string, radius: number) => workspace.applyFiles({
      workingCopyId, operationId, expectedRevision: first.contentRevision,
      changeScope: { kind: 'variant', componentId: 'component-button', variant: 'primary' },
      changes: [{ path: filename, expectedHash: initial.hash, content: `${initial.content}\n.hd-button[data-component-variant="primary"]{border-radius:${radius}px}\n` }],
    });
    const one = await apply(first.workingCopyId, 'worktree-one', 20);
    const two = await apply(second.workingCopyId, 'worktree-two', 30);
    expect(one.contentRevision).not.toBe(two.contentRevision);
    await expect(workspace.applyFiles({
      workingCopyId: first.workingCopyId, operationId: 'apply-second-to-first', expectedRevision: two.contentRevision,
      changeScope: { kind: 'component', componentId: 'component-button' },
      changes: [{ path: filename, expectedHash: initial.hash, content: (await workspace.readFile(second.workingCopyId, filename)).content }],
    })).rejects.toMatchObject({ code: 'source_conflict' });
    expect((await workspace.readFile(first.workingCopyId, filename)).content).toContain('border-radius:20px');
    expect((await workspace.readFile(second.workingCopyId, filename)).content).toContain('border-radius:30px');
    await workspace.close();
    workspace = await createWorkspaceService({ stateDir: path.join(directory, 'state'), watch: false });
    expect((await workspace.openProject({ rootPath: secondRoot })).workingCopyId).toBe(second.workingCopyId);
  });
});
