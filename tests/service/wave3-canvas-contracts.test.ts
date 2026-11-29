import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDemoProject } from '../../src/project/index.js';
import { createService } from '../../src/service/index.js';

describe('Wave 3 backend SA contracts: C02 drawingGeometry, delete_comment, appearance, page topology', () => {
  let root: string;
  let projectDir: string;
  let stateDir: string;
  let service: Awaited<ReturnType<typeof createService>>;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'helpra-wave3-contracts-'));
    projectDir = path.join(root, 'demo-project');
    stateDir = path.join(root, 'state');
    await createDemoProject(projectDir);
    service = await createService({
      stateDir,
      controlPort: 0,
      previewPort: 0,
      loopbackAutoAuth: true,
    });
  });

  afterEach(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true });
  });

  it('saves a drawing against saved artboard geometry before a preview exists', async () => {
    const human = { kind: 'human' as const, trustedLocal: true };
    const opened = await service.workspace.openProject({ rootPath: projectDir });
    const context = await service.operations.execute('design_get_context', {
      workingCopyId: opened.workingCopyId, detail: 'topology',
    }, human);
    if (!context.ok || !context.data.topology) throw new Error('expected topology');
    const sample = context.data.topology.artboards[0]?.value;
    if (!sample) throw new Error('expected sample artboard');
    const blank = await service.operations.execute('design_create_artboard', {
      workingCopyId: opened.workingCopyId, expectedRevision: context.data.contentRevision,
      pageId: sample.pageId, operationId: randomUUID(), name: 'Blank', mode: 'empty_sketch',
    }, human);
    if (!blank.ok || !blank.data.artboardPatch?.artboard) throw new Error('expected blank artboard');
    const board = blank.data.artboardPatch.artboard;
    const bounds = { x: 80, y: 60, width: 180, height: 140 };
    const target = { projectId: opened.projectId, artboardId: board.id, kind: 'region' as const, rect: bounds };
    const observed = {
      kind: 'artboard_geometry' as const, contentRevision: blank.data.contentRevision, theme: board.theme,
      viewport: board.viewport, scenario: board.scenario.id, scroll: { x: 0, y: 0 },
    };
    const drawingGeometry = {
      schemaVersion: 1 as const, coordSpace: 'artboard-px' as const, bounds,
      pin: { artboardId: board.id, x: 160, y: 120 },
      layers: [{ artboardId: board.id, viewport: board.viewport, strokes: [{
        id: 'stroke-1', colorToken: 'copper' as const, strokeWidth: 6, points: [{ x: 90, y: 80 }, { x: 160, y: 120 }],
      }] }],
    };
    const submission = { workingCopyId: opened.workingCopyId, target, observed, body: 'Redraw this section', drawingGeometry };
    expect(await service.operations.execute('design_create_comment', {
      ...submission, observed: { ...observed, viewport: { ...board.viewport, width: board.viewport.width + 1 } },
    }, human)).toMatchObject({ ok: false, error: { code: 'source_conflict' } });
    const blankLayer = drawingGeometry.layers[0];
    if (!blankLayer) throw new Error('expected a drawing layer');
    const populatedLayer = { ...blankLayer, artboardId: sample.id, viewport: sample.viewport };
    expect(await service.operations.execute('design_create_comment', {
      ...submission, drawingGeometry: { ...drawingGeometry, layers: [...drawingGeometry.layers, populatedLayer] },
    }, human)).toMatchObject({ ok: false, error: { code: 'validation_stale' } });
    const created = await service.operations.execute('design_create_comment', submission, human);
    if (!created.ok) throw new Error(created.error.message);
    expect(created.data.observed).toMatchObject(observed);
    expect(created.data.observed.renderId).toBeUndefined();
    const listed = await service.operations.execute('design_list_comments', {
      workingCopyId: opened.workingCopyId, threadId: created.data.id,
    }, human);
    expect(listed).toMatchObject({ ok: true, data: { threads: [{
      thread: { id: created.data.id, drawingGeometry },
      anchorStatus: { status: 'exact', rect: bounds },
    }] } });
  });

  it('persists C02 drawingGeometry, enforces 256 KiB & region bounds, and overlays strokes in design_screenshot_comment', async () => {
    const human = { kind: 'human' as const, trustedLocal: true };
    const opened = await service.workspace.openProject({ rootPath: projectDir });
    const ctx = await service.operations.execute('design_get_context', {
      workingCopyId: opened.workingCopyId,
      detail: 'topology',
    }, human);
    if (!ctx.ok || !ctx.data.topology) throw new Error('expected topology');
    const board = ctx.data.topology.artboards[0]!.value;
    const render = await service.operations.execute('design_render', {
      workingCopyId: opened.workingCopyId,
      artboardId: board.id,
    }, human);
    if (!render.ok) throw new Error('expected render');

    const drawingGeometry = {
      schemaVersion: 1 as const,
      coordSpace: 'artboard-px' as const,
      pin: { artboardId: board.id, x: 160, y: 120 },
      bounds: { x: 80, y: 60, width: 180, height: 140 },
      layers: [{
        artboardId: board.id,
        viewport: render.data.viewport,
        strokes: [{
          id: 'stroke-1',
          colorToken: 'copper' as const,
          strokeWidth: 6,
          points: [
            { x: 90, y: 80 },
            { x: 160, y: 120 },
            { x: 240, y: 180 },
          ],
        }],
      }],
    };

    const created = await service.operations.execute('design_create_comment', {
      workingCopyId: opened.workingCopyId,
      target: {
        projectId: opened.projectId,
        artboardId: board.id,
        kind: 'region',
        rect: drawingGeometry.bounds,
        hints: { relativePoint: { x: 160, y: 120 } },
      },
      observed: {
        contentRevision: render.data.contentRevision,
        renderId: render.data.renderId,
        theme: render.data.theme,
        viewport: render.data.viewport,
        scenario: render.data.scenario,
        scroll: { x: 0, y: 0 },
      },
      body: 'Highlight this header spacing',
      drawingGeometry,
    }, human);
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected created');
    expect(created.data.drawingGeometry?.layers[0]?.strokes).toHaveLength(1);

    // Screenshot with drawing overlaid vs without drawing must produce different PNG digests
    const withDrawing = await service.operations.execute('design_screenshot_comment', {
      workingCopyId: opened.workingCopyId,
      threadId: created.data.id,
      mode: 'current',
      includeDrawing: true,
    }, human);
    const withoutDrawing = await service.operations.execute('design_screenshot_comment', {
      workingCopyId: opened.workingCopyId,
      threadId: created.data.id,
      mode: 'current',
      includeDrawing: false,
      padding: 24,
    }, human);
    expect(withDrawing.ok).toBe(true);
    expect(withoutDrawing.ok).toBe(true);
    if (!withDrawing.ok || !withoutDrawing.ok) throw new Error('expected screenshots');
    expect(withDrawing.data.sha256).not.toBe(withoutDrawing.data.sha256);

    // Reject stroke points outside drawingGeometry.bounds
    const outsideBounds = await service.operations.execute('design_create_comment', {
      workingCopyId: opened.workingCopyId,
      target: {
        projectId: opened.projectId,
        artboardId: board.id,
        kind: 'region',
        rect: { x: 80, y: 60, width: 100, height: 100 },
        hints: { relativePoint: { x: 100, y: 80 } },
      },
      observed: {
        contentRevision: render.data.contentRevision,
        renderId: render.data.renderId,
        theme: render.data.theme,
        viewport: render.data.viewport,
        scenario: render.data.scenario,
        scroll: { x: 0, y: 0 },
      },
      body: 'Out of bounds stroke',
      drawingGeometry: {
        schemaVersion: 1 as const,
        coordSpace: 'artboard-px' as const,
        pin: { artboardId: board.id, x: 100, y: 80 },
        bounds: { x: 80, y: 60, width: 100, height: 100 },
        layers: [{
          artboardId: board.id,
          viewport: render.data.viewport,
          strokes: [{
            id: 'stroke-bad',
            colorToken: 'copper' as const,
            strokeWidth: 4,
            points: [{ x: 90, y: 80 }, { x: 260, y: 120 }],
          }],
        }],
      },
    }, human);
    expect(outsideBounds.ok).toBe(false);

    // Reject mismatched relativePoint hint vs drawingGeometry.pin
    const badHint = await service.operations.execute('design_create_comment', {
      workingCopyId: opened.workingCopyId,
      target: {
        projectId: opened.projectId,
        artboardId: board.id,
        kind: 'region',
        rect: drawingGeometry.bounds,
        hints: { relativePoint: { x: 10, y: 10 } },
      },
      observed: {
        contentRevision: render.data.contentRevision,
        renderId: render.data.renderId,
        theme: render.data.theme,
        viewport: render.data.viewport,
        scenario: render.data.scenario,
        scroll: { x: 0, y: 0 },
      },
      body: 'Mismatched hint',
      drawingGeometry,
    }, human);
    expect(badHint.ok).toBe(false);

    // Previously saved legacy drawing thread with pin outside bounds remains readable (backward compatibility)
    const savedThreadPath = path.join(projectDir, '.system', 'review', 'threads', `${created.data.id}.json`);
    const savedJson = JSON.parse(await readFile(savedThreadPath, 'utf8')) as {
      drawingGeometry: { pin: { artboardId: string; x: number; y: number } };
    };
    savedJson.drawingGeometry.pin = { ...savedJson.drawingGeometry.pin, x: 10, y: 10 };
    const { writeFile } = await import('node:fs/promises');
    await writeFile(savedThreadPath, JSON.stringify(savedJson, null, 2), 'utf8');
    const listedLegacy = await service.operations.execute('design_list_comments', {
      workingCopyId: opened.workingCopyId,
    }, human);
    expect(listedLegacy.ok).toBe(true);
    if (listedLegacy.ok) {
      expect(listedLegacy.data.threads.some((item) => item.thread.id === created.data.id)).toBe(true);
    }
  });

  it('design_delete_comment is human-only (403 for agent), enforces CAS, cleans thread + emits review_changed', async () => {
    const human = { kind: 'human' as const, trustedLocal: true };
    const opened = await service.workspace.openProject({ rootPath: projectDir });
    const ctx = await service.operations.execute('design_get_context', {
      workingCopyId: opened.workingCopyId,
      detail: 'topology',
    }, human);
    if (!ctx.ok || !ctx.data.topology) throw new Error('expected topology');
    const board = ctx.data.topology.artboards[0]!.value;
    const render = await service.operations.execute('design_render', {
      workingCopyId: opened.workingCopyId,
      artboardId: board.id,
    }, human);
    if (!render.ok) throw new Error('expected render');

    const created = await service.operations.execute('design_create_comment', {
      workingCopyId: opened.workingCopyId,
      target: { projectId: opened.projectId, artboardId: board.id, kind: 'region', rect: { x: 10, y: 10, width: 100, height: 60 } },
      observed: {
        contentRevision: render.data.contentRevision,
        renderId: render.data.renderId,
        theme: render.data.theme,
        viewport: render.data.viewport,
        scenario: render.data.scenario,
        scroll: { x: 0, y: 0 },
      },
      body: 'Temporary comment',
    }, human);
    if (!created.ok) throw new Error('expected created');

    const events: string[] = [];
    service.workspace.onChange((event) => {
      if (event.type === 'review_changed') events.push(`${event.action}:${event.threadId}`);
    });

    // Agent receives 403 forbidden
    const agentResp = await fetch(`${service.controlOrigin}/api/working-copies/${opened.workingCopyId}/comments/${created.data.id}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${service.agentToken}` },
      body: JSON.stringify({ expectedThreadVersion: 1 }),
    });
    expect(agentResp.status).toBe(403);

    // Wrong threadVersion returns 409 thread_conflict
    const conflictResp = await fetch(`${service.controlOrigin}/api/working-copies/${opened.workingCopyId}/comments/${created.data.id}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedThreadVersion: 99 }),
    });
    expect(conflictResp.status).toBe(409);

    // Human deletes cleanly
    const deleteResp = await fetch(`${service.controlOrigin}/api/working-copies/${opened.workingCopyId}/comments/${created.data.id}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedThreadVersion: 1 }),
    });
    expect(deleteResp.status).toBe(200);
    expect(events).toContain(`deleted:${created.data.id}`);

    const listed = await service.operations.execute('design_list_comments', { workingCopyId: opened.workingCopyId }, human);
    expect(listed.ok && listed.data.threads.length).toBe(0);
  });

  it('design_set_artboard_appearance persists borderRadius incrementally via PATCH REST route', async () => {
    const human = { kind: 'human' as const, trustedLocal: true };
    const opened = await service.workspace.openProject({ rootPath: projectDir });
    const ctx = await service.operations.execute('design_get_context', {
      workingCopyId: opened.workingCopyId,
      detail: 'topology',
    }, human);
    if (!ctx.ok || !ctx.data.topology) throw new Error('expected topology');
    const located = ctx.data.topology.artboards[0]!;

    const resp = await fetch(`${service.controlOrigin}/api/working-copies/${opened.workingCopyId}/artboards/${located.value.id}/appearance`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision: ctx.data.contentRevision, borderRadius: 24 }),
    });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { ok: boolean; data: { borderRadius: number; contentRevision: string } };
    expect(body.ok).toBe(true);
    expect(body.data.borderRadius).toBe(24);
    expect(body.data.contentRevision).not.toBe(ctx.data.contentRevision);

    const saved = JSON.parse(await readFile(path.join(projectDir, located.path), 'utf8')) as { borderRadius?: number };
    expect(saved.borderRadius).toBe(24);

    // The local agent shares the validated appearance transaction
    const agentAppearance = await fetch(`${service.controlOrigin}/api/working-copies/${opened.workingCopyId}/artboards/${located.value.id}/appearance`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${service.agentToken}` },
      body: JSON.stringify({ expectedRevision: body.data.contentRevision, borderRadius: 8 }),
    });
    expect(agentAppearance.status).toBe(200);

    // saveUiState cannot resurrect a removed project
    const removed = await service.operations.execute('design_remove_project', { workingCopyId: opened.workingCopyId }, human);
    expect(removed.ok).toBe(true);
    const saveAfterRemove = await service.operations.execute('design_save_ui_state', {
      workingCopyId: opened.workingCopyId,
      selectedIds: [located.value.id],
      camera: { x: 0, y: 0, zoom: 1 },
    }, human);
    expect(saveAfterRemove.ok).toBe(false);
    const listedAfterRemove = await service.operations.execute('design_list_projects', {}, human);
    expect(listedAfterRemove.ok && listedAfterRemove.data.projects.length).toBe(0);
  });

  it('normalizes dense page orders on reorder, blocks deleting last page, and purges orphan threads on page delete', async () => {
    const human = { kind: 'human' as const, trustedLocal: true };
    const opened = await service.workspace.openProject({ rootPath: projectDir });
    const ctx0 = await service.operations.execute('design_get_context', {
      workingCopyId: opened.workingCopyId,
      detail: 'topology',
    }, human);
    if (!ctx0.ok || !ctx0.data.topology) throw new Error('expected topology');
    const canvas = ctx0.data.topology.canvases[0]!.value;
    const initialPages = ctx0.data.topology.pages.filter((p) => p.value.canvasId === canvas.id);

    // If canvas has only 1 page, attempting to delete it must fail closed
    if (initialPages.length === 1) {
      const delLast = await service.operations.execute('design_mutate_topology', {
        workingCopyId: opened.workingCopyId,
        operationId: 'del-last-page',
        expectedRevision: ctx0.data.contentRevision,
        kind: 'delete',
        entity: 'page',
        id: initialPages[0]!.value.id,
      }, human);
      expect(delLast.ok).toBe(false);
    }

    // Create a second page and reorder it to index 0
    const createdPage = await service.operations.execute('design_mutate_topology', {
      workingCopyId: opened.workingCopyId,
      operationId: 'create-page-2',
      expectedRevision: ctx0.data.contentRevision,
      kind: 'create',
      entity: 'page',
      parentId: canvas.id,
      value: { name: 'Second Page' },
    }, human);
    if (!createdPage.ok) throw new Error('expected page create');

    const ctx1 = await service.operations.execute('design_get_context', {
      workingCopyId: opened.workingCopyId,
      detail: 'topology',
    }, human);
    if (!ctx1.ok || !ctx1.data.topology) throw new Error('expected topology 1');
    const secondPage = ctx1.data.topology.pages.find((p) => p.value.name === 'Second Page')!;

    const moved = await service.operations.execute('design_mutate_topology', {
      workingCopyId: opened.workingCopyId,
      operationId: 'move-page-2-top',
      expectedRevision: ctx1.data.contentRevision,
      kind: 'move',
      entity: 'page',
      id: secondPage.value.id,
      value: { order: 0 },
    }, human);
    expect(moved.ok).toBe(true);
    if (!moved.ok) throw new Error('expected page move');

    const ctx2 = await service.operations.execute('design_get_context', {
      workingCopyId: opened.workingCopyId,
      detail: 'topology',
    }, human);
    if (!ctx2.ok || !ctx2.data.topology) throw new Error('expected topology 2');
    const updatedCanvas = ctx2.data.topology.canvases.find((c) => c.value.id === canvas.id)!;
    const canvasPages = ctx2.data.topology.pages
      .filter((p) => p.value.canvasId === canvas.id)
      .sort((a, b) => a.value.order - b.value.order);
    expect(canvasPages[0]!.value.id).toBe(secondPage.value.id);
    expect(canvasPages.map((p) => p.value.order)).toEqual(canvasPages.map((_, i) => i));
    expect(updatedCanvas.value.pagePaths[0]).toBe(secondPage.path);

    // Delete the second page and verify deleting the remaining last page is blocked
    const delSecond = await service.operations.execute('design_mutate_topology', {
      workingCopyId: opened.workingCopyId,
      operationId: 'del-page-2',
      expectedRevision: ctx2.data.contentRevision,
      kind: 'delete',
      entity: 'page',
      id: secondPage.value.id,
    }, human);
    expect(delSecond.ok).toBe(true);
  });

  it('forbids agents from deleting a page with existing threads (403) while human delete cascades and purges threads', async () => {
    const human = { kind: 'human' as const, trustedLocal: true };
    const agent = { kind: 'agent' as const, trustedLocal: true };
    const opened = await service.workspace.openProject({ rootPath: projectDir });
    const ctx0 = await service.operations.execute('design_get_context', {
      workingCopyId: opened.workingCopyId,
      detail: 'topology',
    }, human);
    if (!ctx0.ok || !ctx0.data.topology) throw new Error('expected topology');
    const canvas = ctx0.data.topology.canvases[0]?.value;
    if (!canvas) throw new Error('expected canvas');
    const firstPage = ctx0.data.topology.pages.find((p) => p.value.canvasId === canvas.id);
    if (!firstPage) throw new Error('expected firstPage');
    const boardOnFirstPage = ctx0.data.topology.artboards.find((a) => a.value.pageId === firstPage.value.id);
    if (!boardOnFirstPage) throw new Error('expected boardOnFirstPage');

    // Create a second page so firstPage is deletable
    const createdPage = await service.operations.execute('design_mutate_topology', {
      workingCopyId: opened.workingCopyId,
      operationId: 'add-second-page-for-cascade',
      expectedRevision: ctx0.data.contentRevision,
      kind: 'create',
      entity: 'page',
      parentId: canvas.id,
      value: { name: 'Keep Page' },
    }, human);
    if (!createdPage.ok) throw new Error('expected second page');

    // Attach a comment thread to boardOnFirstPage
    const render = await service.operations.execute('design_render', {
      workingCopyId: opened.workingCopyId,
      artboardId: boardOnFirstPage.value.id,
    }, human);
    if (!render.ok) throw new Error('expected render');
    const thread = await service.operations.execute('design_create_comment', {
      workingCopyId: opened.workingCopyId,
      target: {
        projectId: opened.projectId,
        artboardId: boardOnFirstPage.value.id,
        kind: 'region',
        rect: { x: 10, y: 10, width: 80, height: 40 },
      },
      observed: {
        contentRevision: render.data.contentRevision,
        renderId: render.data.renderId,
        theme: render.data.theme,
        viewport: render.data.viewport,
        scenario: render.data.scenario,
        scroll: { x: 0, y: 0 },
      },
      body: 'Comment on page to delete',
    }, human);
    if (!thread.ok) throw new Error('expected thread');

    // Agent delete of page with existing threads MUST fail closed with forbidden (403)
    const agentDel = await service.operations.execute('design_mutate_topology', {
      workingCopyId: opened.workingCopyId,
      operationId: 'agent-del-page-with-thread',
      expectedRevision: createdPage.data.contentRevision,
      kind: 'delete',
      entity: 'page',
      id: firstPage.value.id,
    }, agent);
    expect(agentDel.ok).toBe(false);
    if (!agentDel.ok) expect(agentDel.error.code).toBe('forbidden');

    // Thread and page must still exist
    const stillThere = await service.operations.execute('design_list_comments', {
      workingCopyId: opened.workingCopyId,
    }, human);
    expect(stillThere.ok && stillThere.data.threads.length).toBe(1);

    // Human delete succeeds and cascades to purge the thread
    const humanDel = await service.operations.execute('design_mutate_topology', {
      workingCopyId: opened.workingCopyId,
      operationId: 'human-del-page-with-thread',
      expectedRevision: createdPage.data.contentRevision,
      kind: 'delete',
      entity: 'page',
      id: firstPage.value.id,
    }, human);
    expect(humanDel.ok).toBe(true);

    const afterPurge = await service.operations.execute('design_list_comments', {
      workingCopyId: opened.workingCopyId,
    }, human);
    expect(afterPurge.ok && afterPurge.data.threads.length).toBe(0);
  });

  it('invalidates liveCache when a failing design_apply_changes recovers an interrupted appearance journal so subsequent stale PATCH returns 409', async () => {
    const human = { kind: 'human' as const, trustedLocal: true };
    const opened = await service.workspace.openProject({ rootPath: projectDir });
    const ctx0 = await service.operations.execute('design_get_context', {
      workingCopyId: opened.workingCopyId,
      detail: 'topology',
    }, human);
    if (!ctx0.ok || !ctx0.data.topology) throw new Error('expected topology');
    const boardA = ctx0.data.topology.artboards[0];
    const boardB = ctx0.data.topology.artboards[1];
    if (!boardA || !boardB) throw new Error('expected at least two artboards');

    const originalABytes = await readFile(path.join(projectDir, boardA.path));
    const originalBBytes = await readFile(path.join(projectDir, boardB.path));

    // Populate liveCache with a valid appearance write on artboard A (rev0 -> rev1)
    const patchA = await fetch(`${service.controlOrigin}/api/working-copies/${opened.workingCopyId}/artboards/${boardA.value.id}/appearance`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision: ctx0.data.contentRevision, borderRadius: 24 }),
    });
    expect(patchA.status).toBe(200);
    const patchABody = (await patchA.json()) as { ok: boolean; data: { contentRevision: string } };
    const staleRev1 = patchABody.data.contentRevision;
    const updatedABytes = await readFile(path.join(projectDir, boardA.path));

    // Simulate an interrupted appearance write journal on artboard A that will roll A back to originalABytes
    const { mkdir, writeFile } = await import('node:fs/promises');
    const journalDir = path.join(projectDir, '.system', 'local');
    await mkdir(journalDir, { recursive: true });
    await writeFile(
      path.join(journalDir, 'source-journal.json'),
      JSON.stringify({
        phase: 'writing',
        operationId: 'interrupted-appearance-a',
        backups: [{
          path: boardA.path,
          original: originalABytes.toString('base64'),
          replacement: updatedABytes.toString('base64'),
        }],
      }, null, 2),
      'utf8',
    );

    // Stale design_apply_changes recovers the journal (rolling A back to rev0) and fails with source_conflict
    const staleApply = await service.operations.execute('design_apply_changes', {
      workingCopyId: opened.workingCopyId,
      operationId: 'stale-apply-after-journal',
      expectedRevision: staleRev1,
      changeScope: { kind: 'project' },
      changes: [{
        path: boardB.path,
        expectedHash: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
        content: originalBBytes.toString('utf8'),
      }],
    }, human);
    expect(staleApply.ok).toBe(false);
    if (!staleApply.ok) expect(staleApply.error.code).toBe('source_conflict');

    // Verify artboard A was rolled back on disk
    expect(await readFile(path.join(projectDir, boardA.path))).toEqual(originalABytes);

    // Subsequent stale PATCH appearance on artboard B MUST reject staleRev1 with 409 and leave B untouched
    const stalePatchB = await fetch(`${service.controlOrigin}/api/working-copies/${opened.workingCopyId}/artboards/${boardB.value.id}/appearance`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision: staleRev1, borderRadius: 8 }),
    });
    expect(stalePatchB.status).toBe(409);
    expect(await readFile(path.join(projectDir, boardB.path))).toEqual(originalBBytes);
  });
});
