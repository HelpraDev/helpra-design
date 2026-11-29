import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { manifestSchema } from '../../src/contracts/project.js';
import {
  createDemoProject,
  createWorkspaceService,
  DesignSystemsRegistry,
  LocalRegistry,
  ProjectPathResolver,
  readProjectBytes,
  resolveProjectPath,
  validateDesignSystemRoot,
  type ProjectWorkspace,
} from '../../src/project/index.js';
import { createDesignService } from '../../src/system/index.js';

const execute = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await execute('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-C', cwd, ...args], {
    timeout: 15_000,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' },
  });
  return result.stdout.trim();
}

async function createExternalDesignSystem(dsRoot: string, id = 'helpra-ds'): Promise<string> {
  const tempDemo = `${dsRoot}-seed`;
  await createDemoProject(tempDemo);
  await cp(path.join(tempDemo, 'design-system'), dsRoot, { recursive: true });
  await rm(tempDemo, { recursive: true, force: true });
  const systemPath = path.join(dsRoot, 'system.json');
  const system = JSON.parse(await readFile(systemPath, 'utf8')) as Record<string, unknown>;
  system.id = id;
  system.name = 'Helpra Design System';
  await writeFile(systemPath, JSON.stringify(system, null, 2) + '\n');
  await mkdir(path.join(dsRoot, 'fonts'), { recursive: true });
  await writeFile(path.join(dsRoot, 'fonts/inter-test.woff2'), Buffer.from('wOF2-test-font-bytes'));
  await writeFile(
    path.join(dsRoot, 'tokens.css'),
    `@font-face { font-family: "Inter"; src: url("./fonts/inter-test.woff2") format("woff2"); }\n:root { --hd-surface: #ffffff; --hd-accent: #c46a34; }\n`,
  );
  await git(dsRoot, 'init', '--initial-branch=main');
  await git(dsRoot, 'config', 'user.name', 'DS Fixture');
  await git(dsRoot, 'config', 'user.email', 'ds-fixture@example.invalid');
  await git(dsRoot, 'remote', 'add', 'origin', 'git@example.org:team/design-system.git');
  await git(dsRoot, 'add', '.');
  await git(dsRoot, 'commit', '-m', 'Initial shared design system');
  return git(dsRoot, 'rev-parse', 'HEAD');
}

async function convertDemoToExternalDs(projectRoot: string, systemId = 'helpra-ds'): Promise<void> {
  await createDemoProject(projectRoot);
  await rm(path.join(projectRoot, 'design-system'), { recursive: true, force: true });
  await mkdir(path.join(projectRoot, 'design-system'), { recursive: true });
  await writeFile(
    path.join(projectRoot, 'design-system/README.md'),
    `# Shared Design System\n\nLinked to ${systemId}.\n`,
  );
  const manifestPath = path.join(projectRoot, 'design.manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;
  manifest.designSystemRef = {
    systemId,
    repo: 'git@example.org:team/design-system.git',
  };
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
}

describe('ProjectPathResolver and dual-root security boundaries', () => {
  let directory: string;
  let projectRoot: string;
  let dsRoot: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'design-ds-paths-'));
    projectRoot = path.join(directory, 'project');
    dsRoot = path.join(directory, 'shared-ds');
    await createExternalDesignSystem(dsRoot);
    await convertDemoToExternalDs(projectRoot);
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('routes design-system/* through designSystemRoot while keeping project paths in projectRoot', async () => {
    const resolver = new ProjectPathResolver(projectRoot, dsRoot);
    expect(resolver.routesToDesignSystem('design-system/tokens.css')).toBe(true);
    expect(resolver.routesToDesignSystem('src/landing.html')).toBe(false);

    const resolvedTokens = await resolver.resolve('design-system/tokens.css');
    expect(resolvedTokens).toBe(path.join(dsRoot, 'tokens.css'));
    const bytes = await resolver.readBytes('design-system/tokens.css');
    expect(bytes.toString('utf8')).toContain('--hd-accent: #c46a34');

    const landing = await resolver.readBytes('src/landing.html');
    expect(landing.toString('utf8')).toContain('<!doctype html>');
  });

  it('rejects path traversal, private files, and symlink_escape from both roots', async () => {
    for (const bad of [
      '../outside.txt',
      'design-system/../../outside.txt',
      'design-system/%2e%2e/outside.txt',
      'design-system/.git/config',
      'design-system/.env',
      '.git/config',
      '.env',
    ]) {
      await expect(resolveProjectPath(projectRoot, bad, { designSystemRoot: dsRoot })).rejects.toMatchObject({
        code: expect.stringMatching(/path_outside_root|forbidden_path/),
      });
    }

    const secret = path.join(directory, 'secret.txt');
    await writeFile(secret, 'top-secret');
    await symlink(secret, path.join(dsRoot, 'leak.css'));
    await expect(readProjectBytes(projectRoot, 'design-system/leak.css', false, undefined, undefined, dsRoot)).rejects.toMatchObject({
      code: 'symlink_escape',
    });

    await symlink(secret, path.join(projectRoot, 'src/leak.html'));
    await expect(readProjectBytes(projectRoot, 'src/leak.html', false, undefined, undefined, dsRoot)).rejects.toMatchObject({
      code: 'symlink_escape',
    });

    const symlinkedDs = path.join(directory, 'ds-link');
    await symlink(dsRoot, symlinkedDs);
    await expect(resolveProjectPath(projectRoot, 'design-system/tokens.css', { designSystemRoot: symlinkedDs })).rejects.toMatchObject({
      code: 'symlink_escape',
    });
    await expect(validateDesignSystemRoot(symlinkedDs)).rejects.toMatchObject({
      code: 'symlink_escape',
    });
  });

  it('rejects local absolute filesystem paths in portable designSystemRef.repo', () => {
    const base = {
      schemaVersion: 1,
      projectId: 'project-demo',
      name: 'Demo',
      designSystem: 'design-system/system.json',
      components: 'components',
      canvases: [],
      sourceRoots: ['src'],
      assetRoots: ['assets'],
    };
    expect(
      manifestSchema.safeParse({
        ...base,
        designSystemRef: { systemId: 'helpra-ds', repo: 'git@example.org:team/design-system.git' },
      }).success,
    ).toBe(true);
    for (const invalidRepo of ['/home/user/design-system', 'C:\\design-system', 'file:///tmp/design-system']) {
      expect(
        manifestSchema.safeParse({
          ...base,
          designSystemRef: { systemId: 'helpra-ds', repo: invalidRepo },
        }).success,
      ).toBe(false);
    }
  });
});

describe('DesignSystemsRegistry, LocalRegistry duplicate protection, and workspace integration', () => {
  let directory: string;
  let stateDir: string;
  let dsRoot: string;
  let projectRoot: string;
  let workspace: ProjectWorkspace;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'design-ds-catalog-'));
    stateDir = path.join(directory, 'state');
    dsRoot = path.join(directory, 'shared-ds');
    projectRoot = path.join(directory, 'external-project');
    await createExternalDesignSystem(dsRoot);
    await convertDemoToExternalDs(projectRoot);
    workspace = await createWorkspaceService({ stateDir, watch: false });
  });

  afterEach(async () => {
    await workspace.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('validates registration strictly and returns missing_design_system when unregistered or missing on disk', async () => {
    await expect(workspace.openProject({ rootPath: projectRoot })).rejects.toMatchObject({
      code: 'missing_design_system',
      details: {
        systemId: 'helpra-ds',
        repo: 'git@example.org:team/design-system.git',
      },
    });

    await expect(workspace.registerDesignSystem({ rootPath: dsRoot, systemId: 'wrong-id' })).rejects.toMatchObject({
      code: 'invalid_input',
    });

    const registered = await workspace.registerDesignSystem({ rootPath: dsRoot });
    expect(registered.systemId).toBe('helpra-ds');
    expect(registered.available).toBe(true);
    expect(registered.branch).toBe('main');
    expect(registered.gitCommit).toMatch(/^[a-f0-9]{40}$/);
    expect(registered.remote).toBe('git@example.org:team/design-system.git');

    const persisted = JSON.parse(await readFile(path.join(stateDir, 'design-systems.json'), 'utf8')) as {
      schemaVersion: number;
      systems: { systemId: string; rootPath: string }[];
    };
    expect(persisted.schemaVersion).toBe(1);
    expect(persisted.systems).toHaveLength(1);
    expect(persisted.systems[0]?.systemId).toBe('helpra-ds');

    const opened = await workspace.openProject({ rootPath: projectRoot });
    expect(opened.manifest.designSystemRef?.systemId).toBe('helpra-ds');
    const systems = await workspace.listDesignSystems();
    expect(systems[0]?.connectedProjects).toHaveLength(1);
    expect(systems[0]?.connectedProjects[0]?.workingCopyId).toBe(opened.workingCopyId);

    // Works with design service validation without copying DS files into projectRoot
    const design = createDesignService(workspace);
    const report = await design.validate({ workingCopyId: opened.workingCopyId });
    expect(report.passed).toBe(true);

    // Project transactions cannot mutate external shared DS files
    const before = await workspace.revision(opened.workingCopyId);
    const tokensFile = await workspace.readFile(opened.workingCopyId, 'design-system/tokens.css');
    await expect(
      workspace.applyFiles({
        workingCopyId: opened.workingCopyId,
        operationId: 'mutate-external-ds',
        expectedRevision: before.contentRevision,
        changeScope: { kind: 'project' },
        changes: [{ path: 'design-system/tokens.css', expectedHash: tokensFile.hash, content: ':root{}' }],
      }),
    ).rejects.toMatchObject({ code: 'forbidden_path' });

    // Removing DS from disk surfaces missing_design_system cleanly
    await rm(dsRoot, { recursive: true, force: true });
    await expect(workspace.getProject(opened.workingCopyId)).rejects.toMatchObject({
      code: 'missing_design_system',
      details: { systemId: 'helpra-ds' },
    });
  });

  it('keeps autonomous projects without designSystemRef 100% backward compatible', async () => {
    const autonomousRoot = path.join(directory, 'autonomous');
    await createDemoProject(autonomousRoot);
    const opened = await workspace.openProject({ rootPath: autonomousRoot });
    expect(opened.manifest.designSystemRef).toBeUndefined();
    expect(await workspace.resolveDesignSystemRoot(opened.workingCopyId)).toBeUndefined();
    const design = createDesignService(workspace);
    const report = await design.validate({ workingCopyId: opened.workingCopyId });
    expect(report.passed).toBe(true);
  });

  it('prevents silent duplicates in LocalRegistry and warns on concurrent working copies with same projectId', async () => {
    const registry = new LocalRegistry(path.join(directory, 'reg-state'));
    await registry.load();
    const dirA = path.join(directory, 'proj-a');
    const dirB = path.join(directory, 'proj-b');
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });

    const first = await registry.upsert({
      workingCopyId: 'wc-1',
      projectId: 'project-shared',
      rootPath: dirA,
      lastOpenedAt: new Date().toISOString(),
    });
    expect(first.action).toBe('inserted');
    expect(first.warning).toBeUndefined();

    // Same rootPath with a different workingCopyId updates existing entry instead of duplicating
    const sameRoot = await registry.upsert({
      workingCopyId: 'wc-duplicate-root',
      projectId: 'project-shared',
      rootPath: dirA,
      lastOpenedAt: new Date().toISOString(),
    });
    expect(sameRoot.action).toBe('updated');
    expect(sameRoot.entry.workingCopyId).toBe('wc-1');
    expect(sameRoot.warning?.code).toBe('duplicate_project_updated');
    expect(registry.list()).toHaveLength(1);

    // Different live rootPath with same projectId keeps both working copies but returns explicit warning
    const secondLive = await registry.upsert({
      workingCopyId: 'wc-2',
      projectId: 'project-shared',
      rootPath: dirB,
      lastOpenedAt: new Date().toISOString(),
    });
    expect(secondLive.action).toBe('inserted');
    expect(secondLive.warning?.code).toBe('duplicate_project_id');
    expect(secondLive.duplicateWorkingCopyIds).toEqual(['wc-1']);
    expect(registry.list()).toHaveLength(2);

    // If an old path is moved/deleted, adding the same projectId at a new path updates the stale record
    await rm(dirA, { recursive: true, force: true });
    const dirC = path.join(directory, 'proj-c');
    await mkdir(dirC, { recursive: true });
    const relocated = await registry.upsert({
      workingCopyId: 'wc-3',
      projectId: 'project-shared',
      rootPath: dirC,
      lastOpenedAt: new Date().toISOString(),
    });
    expect(relocated.action).toBe('updated');
    expect(relocated.entry.workingCopyId).toBe('wc-1');
    expect(relocated.entry.rootPath).toBe(dirC);
    expect(relocated.warning?.code).toBe('duplicate_project_updated');
    expect(registry.list()).toHaveLength(2);
  });

  it('watches changes inside designSystemRoot and emits invalidation events', async () => {
    await workspace.close();
    workspace = await createWorkspaceService({ stateDir, watch: true });
    await workspace.registerDesignSystem({ rootPath: dsRoot });
    const opened = await workspace.openProject({ rootPath: projectRoot });
    const events: import('../../src/contracts/project.js').WorkspaceEvent[] = [];
    workspace.onChange((event) => events.push(event));

    await new Promise((resolve) => setTimeout(resolve, 300));
    await writeFile(
      path.join(dsRoot, 'tokens.css'),
      `:root { --hd-surface: #fdfbf7; --hd-accent: #b85d28; }\n`,
    );

    await expect
      .poll(() => events.some((event) => event.type === 'preview-invalidated' && event.workingCopyId === opened.workingCopyId), {
        timeout: 10_000,
      })
      .toBe(true);
    const changed = events.find((event) => event.type === 'project-changed');
    expect(changed?.type === 'project-changed' && changed.changedPaths).toContain('design-system/tokens.css');
    expect(changed?.type === 'project-changed' && changed.contentRevision).not.toBe(opened.contentRevision);
  });

  it('creates a new project linked to a registered design system without copying DS files', async () => {
    await workspace.registerDesignSystem({ rootPath: dsRoot });
    const blankRoot = path.join(directory, 'linked-new');
    const created = await workspace.openProject({ rootPath: blankRoot, create: true, designSystemId: 'helpra-ds' });
    expect(created.manifest.designSystemRef?.systemId).toBe('helpra-ds');
    expect(await readFile(path.join(blankRoot, 'design-system/README.md'), 'utf8')).toContain('helpra-ds');
    await expect(readFile(path.join(blankRoot, 'design-system/system.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    const lock = JSON.parse(await readFile(path.join(blankRoot, 'design.lock.json'), 'utf8')) as {
      designSystem?: { systemId: string; commitSha: string; treeSha256?: string };
    };
    expect(lock.designSystem?.systemId).toBe('helpra-ds');
    expect(lock.designSystem?.commitSha).toMatch(/^[a-f0-9]{40}$/);

    // Standalone registry load/update/remove round-trip
    const direct = new DesignSystemsRegistry(stateDir);
    await direct.load();
    expect(direct.list()).toHaveLength(1);
    await direct.update({ systemId: 'helpra-ds', name: 'Helpra DS v2' });
    expect(direct.get('helpra-ds').name).toBe('Helpra DS v2');
    expect(await direct.remove('helpra-ds')).toBe(true);
    expect(direct.list()).toHaveLength(0);
  });
});
