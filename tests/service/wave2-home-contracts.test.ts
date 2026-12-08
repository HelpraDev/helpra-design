import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDemoProject } from '../../src/project/index.js';
import * as projectPaths from '../../src/project/paths.js';
import * as revisions from '../../src/project/revisions.js';
import { publishSourceView } from '../../src/project/source-view.js';
import { createService } from '../../src/service/index.js';

const REMOVED_OPERATIONS = [
  'design_create_draft',
  'design_list_drafts',
  'design_get_draft',
  'design_add_variant',
  'design_update_variant_metadata',
  'design_apply_variant_changes',
  'design_render_variant',
  'design_compare_variants',
  'design_choose_winner',
  'design_promote_winner',
  'design_discard_draft',
  'design_archive_draft',
  'design_create_draft_from_comment',
  'design_list_draft_comments',
  'design_create_draft_comment',
  'design_get_tweaks',
  'design_apply_tweaks',
  'design_apply_inline_text',
  'design_get_comment_visual_comparison',
  'design_approve_revision',
  'design_list_approvals',
  'design_get_implementation_package',
  'design_export_implementation_package',
] as const;

describe('Wave 2 backend cleanup & Home H01/H02 contracts', () => {
  let root: string;
  let projectDir: string;
  let stateDir: string;
  let service: Awaited<ReturnType<typeof createService>>;

  const startService = () => createService({ stateDir, controlPort: 0, previewPort: 0, loopbackAutoAuth: true });

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'helpra-wave2-contracts-'));
    projectDir = path.join(root, 'demo-project');
    stateDir = path.join(root, 'state');
    await createDemoProject(projectDir);
    service = await startService();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await service.close();
    await rm(root, { recursive: true, force: true });
  });

  it('removes all 23 obsolete backend operations while keeping design_mark_addressed and fast approvals', async () => {
    const names = new Set(service.operations.listOperations({ kind: 'human', trustedLocal: true }).map((item) => item.name));
    for (const removed of REMOVED_OPERATIONS) {
      expect(names.has(removed as never)).toBe(false);
    }
    expect(names.has('design_list_artboard_approvals')).toBe(true);
    expect(names.has('design_set_artboard_approval')).toBe(true);
    expect(names.has('design_list_screen_transitions')).toBe(true);
    expect(names.has('design_set_screen_transitions')).toBe(true);
    expect(names.has('design_validate')).toBe(true);
    expect(names.has('design_list_recents')).toBe(true);
    expect(names.has('design_touch_recent')).toBe(true);
    expect(names.has('design_update_project')).toBe(true);
    expect(names.has('design_remove_project')).toBe(true);

    const agentNames = new Set(service.operations.listOperations({ kind: 'agent', trustedLocal: true }).map((item) => item.name));
    expect(agentNames.has('design_mark_addressed')).toBe(true);
    // Home mutations & recents are restricted to trusted local human actors
    expect(agentNames.has('design_update_project')).toBe(false);
    expect(agentNames.has('design_remove_project')).toBe(false);
    expect(agentNames.has('design_list_recents')).toBe(false);
    expect(agentNames.has('design_touch_recent')).toBe(false);
  });

  it('exposes authMode="trusted_local" on tokenless loopback and authMode="trusted_local" with a bearer token on a trusted listener', async () => {
    const loopbackResp = await fetch(`${service.controlOrigin}/api/identity`);
    expect(loopbackResp.status).toBe(200);
    const loopbackBody = (await loopbackResp.json()) as { ok: boolean; data: { authMode: string; mode: string; actor: string } };
    expect(loopbackBody.ok).toBe(true);
    expect(loopbackBody.data.authMode).toBe('trusted_local');
    expect(loopbackBody.data.mode).toBe('local');
    expect(loopbackBody.data.actor).toBe('human');

    const tokenResp = await fetch(`${service.controlOrigin}/api/identity`, {
      headers: { Authorization: `Bearer ${service.token}` },
    });
    expect(tokenResp.status).toBe(200);
    const tokenBody = (await tokenResp.json()) as { ok: boolean; data: { authMode: string } };
    expect(tokenBody.ok).toBe(true);
    expect(tokenBody.data.authMode).toBe('trusted_local');
  });

  it('enriches design_list_projects with description, canvases[] and exact pendingApprovalCount sum', async () => {
    const human = { kind: 'human' as const, trustedLocal: true };
    const opened = await service.workspace.openProject({ rootPath: projectDir });

    const before = await service.operations.execute('design_list_projects', {}, human);
    expect(before.ok).toBe(true);
    if (!before.ok) throw new Error('expected ok');
    const entryBefore = before.data.projects.find((p) => p.workingCopyId === opened.workingCopyId);
    expect(entryBefore).toBeDefined();
    expect(entryBefore?.canvases?.length).toBeGreaterThan(0);
    expect(entryBefore?.pendingApprovalCount).toBe(0);

    // Mark an artboard as pending_approval and verify both canvas & project counts match
    const context = await service.operations.execute('design_get_context', {
      workingCopyId: opened.workingCopyId,
      detail: 'topology',
    }, human);
    if (!context.ok || !context.data.topology) throw new Error('expected topology');
    const firstArtboard = context.data.topology.artboards[0]?.value;
    expect(firstArtboard).toBeDefined();

    const setRes = await service.operations.execute('design_set_artboard_approval', {
      workingCopyId: opened.workingCopyId,
      artboardId: firstArtboard!.id,
      status: 'pending_approval',
      expectedRevision: context.data.contentRevision,
    }, human);
    expect(setRes.ok).toBe(true);

    const after = await service.operations.execute('design_list_projects', {}, human);
    if (!after.ok) throw new Error('expected ok');
    const entryAfter = after.data.projects.find((p) => p.workingCopyId === opened.workingCopyId);
    expect(entryAfter?.pendingApprovalCount).toBe(1);
    const canvasSum = (entryAfter?.canvases ?? []).reduce((sum, c) => sum + c.pendingApprovalCount, 0);
    expect(entryAfter?.pendingApprovalCount).toBe(canvasSum);
  });

  it('updates the catalog date after an artboard source edit while ignoring newer untracked files', async () => {
    const human = { kind: 'human' as const, trustedLocal: true };
    const manifest = path.join(projectDir, 'design.manifest.json');
    const past = new Date('2024-01-01T00:00:00.000Z');
    await utimes(manifest, past, past);
    const { workingCopyId, contentRevision } = await service.workspace.openProject({ rootPath: projectDir });
    const before = await service.operations.execute('design_list_projects', {}, human);
    if (!before.ok) throw new Error(before.error.message);
    const previous = before.data.projects.find(project => project.workingCopyId === workingCopyId);

    const relative = 'src/landing.html';
    const filename = path.join(projectDir, relative);
    const source = await service.workspace.readFile(workingCopyId, relative);
    const result = await service.operations.execute('design_apply_changes', {
      workingCopyId, expectedRevision: contentRevision, operationId: 'edit-project-source', changeScope: { kind: 'project' },
      changes: [{ path: relative, expectedHash: source.hash, content: source.content + '\n<!-- Updated landing source -->' }],
    }, human);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.data.contentRevision).not.toBe(contentRevision);
    expect((await stat(manifest)).mtime.toISOString()).toBe(past.toISOString());

    const edited = new Date(Date.now() + 60_000);
    await utimes(filename, edited, edited.getTime() / 1000 + 0.0007);
    const sourceUpdatedAt = (await stat(filename)).mtime.toISOString();
    const unrelated = path.join(projectDir, 'local-draft.log');
    await writeFile(unrelated, 'Local diagnostics');
    await utimes(unrelated, edited, new Date(edited.getTime() + 60_000));

    const after = await service.operations.execute('design_list_projects', {}, human);
    if (!after.ok) throw new Error(after.error.message);
    expect(after.data.projects).toContainEqual(expect.objectContaining({
      workingCopyId, updatedAt: sourceUpdatedAt, projectFolder: 'demo-project',
    }));
    expect(previous?.updatedAt).toBeDefined();
    expect(previous?.updatedAt).not.toBe(sourceUpdatedAt);
  });

  it('returns an external manifest rename and its new date on the first catalog read of an unwatched copy', async () => {
    const { workingCopyId } = await service.workspace.openProject({ rootPath: projectDir });
    await service.close();
    service = await startService();
    const human = { kind: 'human' as const, trustedLocal: true };
    const before = await service.operations.execute('design_list_projects', {}, human);
    if (!before.ok) throw new Error(before.error.message);
    expect(before.data.projects).toContainEqual(expect.objectContaining({ workingCopyId, name: 'Helpra Studio' }));

    const filename = path.join(projectDir, 'design.manifest.json');
    const manifest = JSON.parse(await readFile(filename, 'utf8'));
    manifest.name = 'Renamed outside Helpra Design';
    const canvasFile = path.join(projectDir, 'canvases/landing/canvas.json');
    const canvas = JSON.parse(await readFile(canvasFile, 'utf8'));
    canvas.name = 'Renamed landing canvas';
    await writeFile(canvasFile, JSON.stringify(canvas));
    await writeFile(filename, JSON.stringify(manifest));
    const edited = new Date(Date.now() + 60_000);
    await utimes(filename, edited, edited.getTime() / 1000 + 0.0007);
    const updatedAt = (await stat(filename)).mtime.toISOString();

    const first = await service.operations.execute('design_list_projects', {}, human);
    if (!first.ok) throw new Error(first.error.message);
    expect(first.data.projects).toContainEqual(expect.objectContaining({
      workingCopyId, name: manifest.name, updatedAt,
      canvases: expect.arrayContaining([expect.objectContaining({ id: 'canvas-landing', name: canvas.name })]),
    }));
  });

  it('stats referenced source on catalog reads without scanning or opening a large asset inventory', async () => {
    const { workingCopyId } = await service.workspace.openProject({ rootPath: projectDir });
    await service.close();
    const asset = Buffer.alloc(32 * 1024, 5);
    for (let start = 0; start < 1_200; start += 40) {
      await Promise.all(Array.from({ length: 40 }, (_, offset) =>
        writeFile(path.join(projectDir, 'assets', `image-${start + offset}.png`), asset)));
    }
    service = await startService();
    const source = path.join(projectDir, 'src/landing.html');
    const edited = new Date(Date.now() + 60_000);
    await utimes(source, edited, edited);

    const scan = vi.spyOn(revisions, 'scanRevision');
    const hash = vi.spyOn(projectPaths, 'hashBytes');
    const enumerate = vi.spyOn(projectPaths, 'projectEntries');
    const read = vi.spyOn(projectPaths, 'readProjectFile');
    for (let request = 0; request < 2; request++) {
      const catalog = await service.operations.execute('design_list_projects', {}, { kind: 'human', trustedLocal: true });
      if (!catalog.ok) throw new Error(catalog.error.message);
      expect(catalog.data.projects).toContainEqual(expect.objectContaining({ workingCopyId, updatedAt: edited.toISOString() }));
    }
    expect(scan).not.toHaveBeenCalled();
    expect(hash).not.toHaveBeenCalled();
    expect(enumerate).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalled();
    expect(read.mock.calls.map(([, file]) => file)).not.toEqual(expect.arrayContaining([expect.stringMatching(/^(assets|src|fixtures)\//)]));
  });

  it('keeps current approval counts while Home reads the pinned snapshot date', async () => {
    const { workingCopyId, contentRevision } = await service.workspace.openProject({ rootPath: projectDir });
    const saved = await service.workspace.ensureSnapshot(workingCopyId, contentRevision);
    const human = { kind: 'human' as const, trustedLocal: true };
    const approval = await service.operations.execute('design_set_artboard_approval', {
      workingCopyId, artboardId: 'artboard-landing-desktop', status: 'pending_approval', expectedRevision: contentRevision,
    }, human);
    if (!approval.ok) throw new Error(approval.error.message);
    const filename = path.join(projectDir, 'src/landing.html');
    const edited = new Date(Date.now() + 60_000);
    await writeFile(filename, (await readFile(filename, 'utf8')) + '\n<!-- External edit -->');
    await utimes(filename, edited, edited);

    const expectCatalog = async (updatedAt: string) => {
      const result = await service.operations.execute('design_list_projects', {}, human);
      if (!result.ok) throw new Error(result.error.message);
      const project = result.data.projects.find(project => project.workingCopyId === workingCopyId);
      expect(project?.updatedAt).toBe(updatedAt);
      expect(project?.pendingApprovalCount).toBe(1);
      expect(project?.canvases?.find(canvas => canvas.id === 'canvas-landing')?.pendingApprovalCount).toBe(1);
    };
    await expectCatalog(edited.toISOString());
    await publishSourceView(projectDir, contentRevision);
    await expectCatalog(saved.createdAt);
    const historical = await service.workspace.summarizeProjectCatalog(workingCopyId, { revision: contentRevision, includeMetadata: true });
    expect(historical.updatedAt).toBe(saved.createdAt);
    expect(historical.pendingApprovalCount).toBe(0);
    await publishSourceView(projectDir);
    await expectCatalog(edited.toISOString());
  });

  it('updates manifest name & description via PATCH /api/working-copies/:id and syncs recents.json (0600)', async () => {
    const opened = await service.workspace.openProject({ rootPath: projectDir });
    const listBefore = await service.operations.execute('design_list_projects', {}, { kind: 'human', trustedLocal: true });
    if (!listBefore.ok) throw new Error('expected list');
    const canvasId = listBefore.data.projects[0]?.canvases?.[0]?.id;
    expect(canvasId).toBeTruthy();

    // Touch recent canvas via HTTP POST /api/recents
    const touchResp = await fetch(`${service.controlOrigin}/api/recents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'canvas', workingCopyId: opened.workingCopyId, canvasId }),
    });
    expect(touchResp.status).toBe(200);
    const recentsStat = await stat(path.join(stateDir, 'recents.json'));
    expect(recentsStat.isFile()).toBe(true);
    if (process.platform !== 'win32') expect(recentsStat.mode & 0o777).toBe(0o600);

    // Update project name & description via PATCH /api/working-copies/:id
    const patchResp = await fetch(`${service.controlOrigin}/api/working-copies/${opened.workingCopyId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: opened.contentRevision,
        name: 'Updated Portal Name',
        description: 'Mobile & desktop checkout flows',
      }),
    });
    expect(patchResp.status).toBe(200);
    const patchBody = (await patchResp.json()) as { ok: boolean; data: { contentRevision: string } };
    expect(patchBody.ok).toBe(true);

    // Verify description & name persisted in list + recents synced
    const recentsResp = await fetch(`${service.controlOrigin}/api/recents?limit=4`);
    expect(recentsResp.status).toBe(200);
    const recentsBody = (await recentsResp.json()) as { ok: boolean; data: { items: { kind: string; projectName?: string }[] } };
    expect(recentsBody.data.items).toHaveLength(1);
    expect(recentsBody.data.items[0]?.projectName).toBe('Updated Portal Name');

    // Clear description via null
    const clearResp = await fetch(`${service.controlOrigin}/api/working-copies/${opened.workingCopyId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: patchBody.data.contentRevision,
        description: null,
      }),
    });
    expect(clearResp.status).toBe(200);
    const manifestJson = JSON.parse(await readFile(path.join(projectDir, 'design.manifest.json'), 'utf8')) as Record<string, unknown>;
    expect(manifestJson.name).toBe('Updated Portal Name');
    expect('description' in manifestJson).toBe(false);
  });

  it('design_remove_project is strictly fail-closed: removes from registry & recents without touching files on disk, and blocks agents', async () => {
    const opened = await service.workspace.openProject({ rootPath: projectDir });
    const listBefore = await service.operations.execute('design_list_projects', {}, { kind: 'human', trustedLocal: true });
    if (!listBefore.ok) throw new Error('expected list');
    const canvasId = listBefore.data.projects[0]?.canvases?.[0]?.id;
    await service.workspace.touchRecent({ kind: 'canvas', workingCopyId: opened.workingCopyId, canvasId: canvasId! });

    // Agent is forbidden from removing or updating projects
    const agentDelete = await fetch(`${service.controlOrigin}/api/working-copies/${opened.workingCopyId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${service.agentToken}` },
    });
    expect(agentDelete.status).toBe(403);

    // Human removes project from local catalog
    const manifestBefore = await readFile(path.join(projectDir, 'design.manifest.json'), 'utf8');
    const humanDelete = await fetch(`${service.controlOrigin}/api/working-copies/${opened.workingCopyId}`, {
      method: 'DELETE',
    });
    expect(humanDelete.status).toBe(200);
    const deleteBody = (await humanDelete.json()) as { ok: boolean; data: { removed: boolean; workingCopyId: string } };
    expect(deleteBody.ok).toBe(true);
    expect(deleteBody.data.removed).toBe(true);

    // Registry & recents no longer contain the project
    expect(await service.workspace.listWorkingCopies()).toHaveLength(0);
    expect(await service.workspace.listRecents()).toHaveLength(0);

    // Project files on disk are 100% untouched!
    const manifestAfter = await readFile(path.join(projectDir, 'design.manifest.json'), 'utf8');
    expect(manifestAfter).toBe(manifestBefore);
  });

  it('keeps design_mark_addressed working end-to-end with extracted src/review/comparison.ts', async () => {
    const human = { kind: 'human' as const, trustedLocal: true };
    const agent = { kind: 'agent' as const, trustedLocal: true };
    const opened = await service.workspace.openProject({ rootPath: projectDir });
    const ctx = await service.operations.execute('design_get_context', {
      workingCopyId: opened.workingCopyId,
      detail: 'topology',
    }, human);
    if (!ctx.ok || !ctx.data.topology) throw new Error('expected topology');
    const artboardId = ctx.data.topology.artboards[0]!.value.id;
    const render = await service.operations.execute('design_render', {
      workingCopyId: opened.workingCopyId,
      artboardId,
    }, human);
    if (!render.ok) throw new Error('expected render');

    const created = await service.operations.execute('design_create_comment', {
      workingCopyId: opened.workingCopyId,
      target: {
        projectId: opened.projectId,
        artboardId,
        kind: 'region',
        rect: { x: 10, y: 10, width: 120, height: 48 },
      },
      observed: {
        contentRevision: render.data.contentRevision,
        renderId: render.data.renderId,
        theme: render.data.theme,
        viewport: render.data.viewport,
        scenario: render.data.scenario,
        scroll: { x: 0, y: 0 },
      },
      body: 'Adjust button contrast',
      changeScope: { kind: 'artboard', artboardId },
    }, human);
    if (!created.ok) throw new Error('expected comment');

    await new Promise((resolve) => setTimeout(resolve, 15));
    const validation = await service.operations.execute('design_validate', {
      workingCopyId: opened.workingCopyId,
      scope: { kind: 'artboard', artboardId },
      visual: true,
    }, agent);
    if (!validation.ok) throw new Error('expected validation');

    const addressed = await service.operations.execute('design_mark_addressed', {
      workingCopyId: opened.workingCopyId,
      threadId: created.data.id,
      expectedThreadVersion: created.data.threadVersion,
      contentRevision: opened.contentRevision,
      validationId: validation.data.id,
      captureIds: validation.data.captureIds,
      limitations: ['Verified visual comparison end-to-end'],
      summary: 'Updated contrast tokens',
    }, agent);
    if (!addressed.ok) throw new Error(`expected addressed, got: ${addressed.error.code} ${addressed.error.message}`);
    expect(addressed.data.status).toBe('addressed');
    expect(addressed.data.addressed?.visualComparison?.threadId).toBe(created.data.id);
  }, 60_000);
});
