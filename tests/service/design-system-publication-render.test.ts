import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  computeDesignSystemPin,
  createDemoProject,
  createWorkspaceService,
  type ProjectWorkspace,
} from '../../src/project/index.js';
import { buildPreview } from '../../src/render/build.js';
import { prepareRenderInputs, readRenderSelection } from '../../src/render/inputs.js';
import { validatePublication } from '../../src/publication/validate.js';
import { createService } from '../../src/service/index.js';

const execute = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await execute('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-C', cwd, ...args], {
    timeout: 15_000,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' },
  });
  return result.stdout.trim();
}

async function createSharedDsRepo(dsRoot: string, systemId = 'helpra-ds'): Promise<string> {
  const seed = `${dsRoot}-seed`;
  await createDemoProject(seed);
  await cp(path.join(seed, 'design-system'), dsRoot, { recursive: true });
  await rm(seed, { recursive: true, force: true });

  const systemPath = path.join(dsRoot, 'system.json');
  const system = JSON.parse(await readFile(systemPath, 'utf8')) as Record<string, unknown>;
  system.id = systemId;
  system.name = 'Helpra DS';
  await writeFile(systemPath, JSON.stringify(system, null, 2) + '\n');

  await mkdir(path.join(dsRoot, 'fonts'), { recursive: true });
  await writeFile(path.join(dsRoot, 'fonts/inter-regular.woff2'), Buffer.from('wOF2-external-inter-regular'));
  await writeFile(
    path.join(dsRoot, 'tokens.css'),
    `@font-face { font-family: "Inter"; src: url("./fonts/inter-regular.woff2") format("woff2"); }\n:root { --hd-bg: #f6f3ee; --hd-copper: #c46a34; }\nbody { background: var(--hd-bg); font-family: "Inter", sans-serif; }\n`,
  );

  await git(dsRoot, 'init', '--initial-branch=main');
  await git(dsRoot, 'config', 'user.name', 'DS Test');
  await git(dsRoot, 'config', 'user.email', 'ds-test@example.invalid');
  await git(dsRoot, 'remote', 'add', 'origin', 'git@example.org:team/design-system.git');
  await git(dsRoot, 'add', '.');
  await git(dsRoot, 'commit', '-m', 'Initial shared DS');
  return git(dsRoot, 'rev-parse', 'HEAD');
}

async function createExternalProjectFixture(projectRoot: string, dsRoot: string, systemId = 'helpra-ds'): Promise<string> {
  await createDemoProject(projectRoot);
  await writeFile(path.join(projectRoot, 'src/coverage-samples.html'), '<!doctype html><title>Static publication fixture</title>\n');
  await rm(path.join(projectRoot, 'design-system'), { recursive: true, force: true });
  await mkdir(path.join(projectRoot, 'design-system'), { recursive: true });
  await writeFile(
    path.join(projectRoot, 'design-system/README.md'),
    `# External Design System\n\nUses ${systemId}.\n`,
  );

  // Add a nested HTML frame that references ../../../design-system/tokens.css without edits
  const nestedHtmlPath = 'src/pages/dashboard/index.html';
  await mkdir(path.join(projectRoot, path.dirname(nestedHtmlPath)), { recursive: true });
  await writeFile(
    path.join(projectRoot, nestedHtmlPath),
    `<!doctype html>\n<html lang="ru"><head><meta charset="utf-8"><link rel="stylesheet" href="../../../design-system/tokens.css"></head><body><main class="shell"><h1>Dashboard</h1></main></body></html>\n`,
  );
  const landingBoardPath = path.join(projectRoot, 'canvases/landing/pages/main/artboards/desktop/artboard.json');
  const board = JSON.parse(await readFile(landingBoardPath, 'utf8')) as { entrypoint: { kind: string; path: string } };
  board.entrypoint = { kind: 'html', path: nestedHtmlPath };
  await writeFile(landingBoardPath, JSON.stringify(board, null, 2) + '\n');

  const manifestPath = path.join(projectRoot, 'design.manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;
  manifest.designSystemRef = {
    systemId,
    repo: 'git@example.org:team/design-system.git',
  };
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

  const pin = await computeDesignSystemPin(dsRoot, systemId);
  if (!pin) throw new Error('Expected committed DS pin');
  const lockPath = path.join(projectRoot, 'design.lock.json');
  const lock = JSON.parse(await readFile(lockPath, 'utf8')) as Record<string, unknown>;
  lock.designSystem = pin;
  await writeFile(lockPath, JSON.stringify(lock, null, 2) + '\n');

  await git(projectRoot, 'init', '--initial-branch=main');
  await git(projectRoot, 'config', 'user.name', 'Project Test');
  await git(projectRoot, 'config', 'user.email', 'project-test@example.invalid');
  await git(projectRoot, 'add', '.');
  await git(projectRoot, 'commit', '-m', 'Initial project linked to external DS');
  return git(projectRoot, 'rev-parse', 'HEAD');
}

describe('external designSystemRoot preview build, publication validation, and HTTP catalog API', () => {
  let directory: string;
  let stateDir: string;
  let dsRoot: string;
  let projectRoot: string;
  let dsCommit: string;
  let projectCommit: string;
  let workspace: ProjectWorkspace | undefined;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'design-ds-render-pub-'));
    stateDir = path.join(directory, 'state');
    dsRoot = path.join(directory, 'helpra-ds');
    projectRoot = path.join(directory, 'project');
    dsCommit = await createSharedDsRepo(dsRoot);
    projectCommit = await createExternalProjectFixture(projectRoot, dsRoot);
  });

  afterEach(async () => {
    await workspace?.close();
    workspace = undefined;
    await rm(directory, { recursive: true, force: true });
  });

  it('builds preview with ../../../design-system/tokens.css and fonts resolved from external designSystemRoot', async () => {
    workspace = await createWorkspaceService({ stateDir, watch: false });
    await workspace.registerDesignSystem({ rootPath: dsRoot });
    const project = await workspace.openProject({ rootPath: projectRoot });
    const reader = await workspace.openSnapshot(project.workingCopyId, project.contentRevision);
    const selection = await readRenderSelection(reader, 'artboard-landing-desktop');
    const prepared = await prepareRenderInputs(reader, selection, 'light');

    expect(prepared.inputs.has('src/pages/dashboard/index.html')).toBe(true);
    expect(prepared.inputs.has('design-system/tokens.css')).toBe(true);
    expect(prepared.inputs.has('design-system/fonts/inter-regular.woff2')).toBe(true);

    const output = await buildPreview({
      ...prepared,
      record: {
        renderId: 'render-11111111-1111-4111-8111-111111111111',
        channelId: '22222222-2222-4222-8222-222222222222',
        projectId: project.projectId,
        workingCopyId: project.workingCopyId,
        artboardId: 'artboard-landing-desktop',
        contentRevision: project.contentRevision,
        theme: 'light',
        scenario: 'default',
        viewport: { width: 1120, height: 800 },
        rendererVersion: 'helpra-web@0.1.0',
        dependencyDigest: prepared.dependencyDigest,
        status: 'ready',
        diagnostics: [],
        createdAt: new Date().toISOString(),
      },
      artboard: selection.artboard,
      stateDir,
      controlOrigin: 'http://127.0.0.1:4310',
      designSystemRoot: dsRoot,
    });

    expect(output.entryFile).toBe('src/pages/dashboard/index.html');
    expect(output.files).toContain('design-system/tokens.css');
    expect(output.files).toContain('design-system/fonts/inter-regular.woff2');
    const builtCss = await readFile(path.join(output.root, 'design-system/tokens.css'), 'utf8');
    expect(builtCss).toContain('--hd-copper: #c46a34');

    // Also verify Vite React build path with external designSystemRoot
    const reactSelection = await readRenderSelection(reader, 'artboard-app-desktop');
    const reactPrepared = await prepareRenderInputs(reader, reactSelection, 'light');
    const reactOutput = await buildPreview({
      ...reactPrepared,
      record: {
        renderId: 'render-33333333-3333-4333-8333-333333333333',
        channelId: '44444444-4444-4444-8444-444444444444',
        projectId: project.projectId,
        workingCopyId: project.workingCopyId,
        artboardId: 'artboard-app-desktop',
        contentRevision: project.contentRevision,
        theme: 'light',
        scenario: 'default',
        viewport: { width: 1120, height: 800 },
        rendererVersion: 'helpra-web@0.1.0',
        dependencyDigest: reactPrepared.dependencyDigest,
        status: 'ready',
        diagnostics: [],
        createdAt: new Date().toISOString(),
      },
      artboard: reactSelection.artboard,
      stateDir,
      controlOrigin: 'http://127.0.0.1:4310',
      designSystemRoot: dsRoot,
    });
    expect(reactOutput.entryFile).toBe('index.html');
    expect(reactOutput.files.some((file) => file.endsWith('.js'))).toBe(true);
  });

  it('validates publication with designSystemRef and lightweight design.lock.json pin (README-only design-system/)', async () => {
    const receipt = await validatePublication(
      projectRoot,
      'project-helpra-demo',
      projectCommit,
      false,
      undefined,
      { designSystemRoot: dsRoot },
    );
    expect(receipt.projectId).toBe('project-helpra-demo');
    expect(receipt.system.gitCommit).toBe(dsCommit);
    expect(receipt.topology.artboards).toBeGreaterThan(0);

    // Fails with missing_design_system when designSystemRoot is omitted
    await expect(validatePublication(projectRoot, 'project-helpra-demo', projectCommit)).rejects.toMatchObject({
      code: 'missing_design_system',
    });

    // Fails when pinned commitSha differs from designSystemRoot HEAD
    const lockPath = path.join(projectRoot, 'design.lock.json');
    const originalLock = await readFile(lockPath, 'utf8');
    const driftedLock = JSON.parse(originalLock) as { designSystem: { commitSha: string } };
    driftedLock.designSystem.commitSha = '0'.repeat(40);
    await writeFile(lockPath, JSON.stringify(driftedLock, null, 2) + '\n');
    try {
      await expect(
        validatePublication(projectRoot, 'project-helpra-demo', undefined, false, undefined, { designSystemRoot: dsRoot }),
      ).rejects.toMatchObject({ code: 'publication_invalid' });
    } finally {
      await writeFile(lockPath, originalLock);
    }
  });

  it('serves design system catalog via HTTP API and standalone browser operations', async () => {
    const service = await createService({ stateDir, controlPort: 0, previewPort: 0 });
    try {
      const headers = {
        Authorization: `Bearer ${service.token}`,
        'Content-Type': 'application/json',
      };

      const registerResponse = await fetch(`${service.controlOrigin}/api/design-systems`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ rootPath: dsRoot }),
      });
      expect(registerResponse.status).toBe(200);
      const registerPayload = (await registerResponse.json()) as { ok: boolean; data: { systemId: string } };
      expect(registerPayload.ok).toBe(true);
      expect(registerPayload.data.systemId).toBe('helpra-ds');

      const listResponse = await fetch(`${service.controlOrigin}/api/design-systems`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${service.token}` },
      });
      expect(listResponse.status).toBe(200);
      const listPayload = (await listResponse.json()) as { ok: boolean; data: { systems: { systemId: string }[] } };
      expect(listPayload.data.systems).toHaveLength(1);

      const browse = await service.operations.execute(
        'design_browse_design_system',
        { systemId: 'helpra-ds', browser: { kind: 'catalog' } },
        { kind: 'human', trustedLocal: true },
      );
      expect(browse.ok).toBe(true);
      if (browse.ok && browse.data.browser.kind === 'catalog') {
        expect(browse.data.browser.files.some((file) => file.path === 'design-system/tokens.css')).toBe(true);
      }

      const updateResponse = await fetch(`${service.controlOrigin}/api/design-systems/helpra-ds`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ name: 'Helpra Shared DS' }),
      });
      expect(updateResponse.status).toBe(200);

      const deleteResponse = await fetch(`${service.controlOrigin}/api/design-systems/helpra-ds`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${service.token}` },
      });
      expect(deleteResponse.status).toBe(200);
      const deletePayload = (await deleteResponse.json()) as { ok: boolean; data: { removed: boolean } };
      expect(deletePayload.data.removed).toBe(true);
    } finally {
      await service.close();
    }
  });
});
