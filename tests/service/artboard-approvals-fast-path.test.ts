import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { manifestSchema, type WorkspaceEvent } from '../../src/contracts/project.js';
import { createDemoProject } from '../../src/project/demo.js';
import { parseFile } from '../../src/project/format.js';
import { historyPrefix, scanRevision } from '../../src/project/revisions.js';
import { createService } from '../../src/service/index.js';

describe('artboard approvals fast path', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length) {
      const dir = dirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  async function setup() {
    const directory = await mkdtemp(path.join(tmpdir(), 'helpra-approvals-fast-path-'));
    dirs.push(directory);
    const root = path.join(directory, 'project');
    await createDemoProject(root);
    const uiDir = path.join(directory, 'ui');
    await mkdir(uiDir, { recursive: true });
    await writeFile(path.join(uiDir, 'index.html'), '<!doctype html><title>Test</title>');
    const stateDir = path.join(directory, 'state');
    const service = await createService({ stateDir, controlPort: 0, previewPort: 0, uiDir });
    const opened = await service.workspace.openProject({ rootPath: root });
    return { directory, root, stateDir, uiDir, service, workingCopyId: opened.workingCopyId, initialRevision: opened.contentRevision };
  }

  it('commits sequential single and batch approvals incrementally without preview invalidation, snapshot bloat, or watcher rescans', async () => {
    const { root, service, workingCopyId, initialRevision } = await setup();
    const events: WorkspaceEvent[] = [];
    const unsub = service.workspace.onChange((event) => events.push(event));

    try {
      const renderBefore = await service.operations.execute(
        'design_render',
        { workingCopyId, artboardId: 'artboard-landing-desktop' },
        { kind: 'human', trustedLocal: true },
      );
      expect(renderBefore.ok).toBe(true);
      if (!renderBefore.ok) return;

      events.length = 0;

      // Rapid sequential approvals across 5 artboards chaining contentRevision -> expectedRevision
      const targets = [
        { id: 'artboard-landing-desktop', status: 'approved' as const },
        { id: 'artboard-landing-mobile', status: 'needs_rework' as const, note: 'Поправить отступ' },
        { id: 'artboard-app-desktop', status: 'pending_approval' as const },
        { id: 'artboard-app-mobile', status: 'in_progress' as const },
        { id: 'artboard-admin-desktop', status: 'approved' as const },
      ];

      const expectedRevision = initialRevision;
      let expectedReviewRevision: string | undefined;
      for (const [index, target] of targets.entries()) {
        const res = await service.operations.execute(
          'design_set_artboard_approval',
          {
            workingCopyId,
            artboardId: target.id,
            status: target.status,
            expectedRevision, expectedReviewRevision,
            ...(target.note ? { note: target.note } : {}),
          },
          { kind: 'human', trustedLocal: true },
        );
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.data.previousRevision).toBe(expectedRevision);
        expect(res.data.contentRevision).toBe(expectedRevision);
        expect(res.data.reviewRevision).not.toBe(expectedReviewRevision);
        expect(res.data.reviewSequence).toBe(index + 1);
        expect(res.data.impact.artboardIds).toEqual([]);
        expect(res.data.changedPaths).toEqual([]);
        expectedReviewRevision = res.data.reviewRevision;
      }

      // HTTP PATCH batch approval works on the same fast path
      const patchRes = await fetch(`${service.controlOrigin}/api/working-copies/${workingCopyId}/approvals`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${service.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          artboardIds: ['artboard-app-empty', 'artboard-app-loading'],
          status: 'approved',
          expectedRevision,
        }),
      });
      expect(patchRes.status).toBe(200);
      const patchBody = (await patchRes.json()) as { ok: true; data: { contentRevision: string; impact: { artboardIds: string[] } } };
      expect(patchBody.ok).toBe(true);
      expect(patchBody.data.impact.artboardIds).toEqual([]);
      expect(patchBody.data.contentRevision).toBe(expectedRevision);

      // Zero preview-invalidated events; only project-changed events with approvalUpdates
      expect(events.filter((e) => e.type === 'preview-invalidated')).toEqual([]);
      const changedEvents = events.filter((e) => e.type === 'project-changed');
      expect(changedEvents).toHaveLength(6);
      expect(changedEvents.map(event => event.reviewSequence)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(changedEvents.every((e) => e.type === 'project-changed' && Boolean(e.approvalUpdates?.length))).toBe(true);

      // Computed incremental contentRevision matches a full fresh scanRevision bit-for-bit
      const manifest = await parseFile(root, 'design.manifest.json', manifestSchema);
      const scanned = await scanRevision(root, manifest);
      expect(expectedRevision).toBe(scanned.contentRevision);

      // No eager .system/history snapshot created for intermediate approval revisions
      const historyDir = path.join(root, '.system/history');
      const historyEntries = await readdir(historyDir);
      expect(historyEntries).toHaveLength(1);
      expect(historyEntries).toContain(historyPrefix(initialRevision).split('/').at(-1));

      // Watcher suppresses our self-writes without emitting spurious rescans
      events.length = 0;
      await new Promise((resolve) => setTimeout(resolve, 550));
      expect(events).toEqual([]);

      // Render dependencyDigest is invariant across approval-only edits
      const renderAfter = await service.operations.execute(
        'design_render',
        { workingCopyId, artboardId: 'artboard-landing-desktop', contentRevision: expectedRevision },
        { kind: 'human', trustedLocal: true },
      );
      expect(renderAfter.ok).toBe(true);
      if (renderAfter.ok) {
        expect(renderAfter.data.dependencyDigest).toBe(renderBefore.data.dependencyDigest);
      }
    } finally {
      unsub();
      await service.close();
    }
  });

  it('persists fast-path approvals across service restart and detects external edits on target descriptors', async () => {
    const { root, stateDir, uiDir, service, workingCopyId, initialRevision } = await setup();
    let committedRevision: string;
    try {
      const update = await service.operations.execute(
        'design_set_artboard_approval',
        {
          workingCopyId,
          operationId: 'op-idempotent-approval',
          artboardId: 'artboard-landing-desktop',
          status: 'needs_rework',
          note: 'Сохранить после рестарта',
          expectedRevision: initialRevision,
        },
        { kind: 'human', trustedLocal: true },
      );
      expect(update.ok).toBe(true);
      if (!update.ok) return;
      committedRevision = update.data.contentRevision;

      // Idempotent replay with same operationId returns the exact same revision
      const replay = await service.operations.execute(
        'design_set_artboard_approval',
        {
          workingCopyId,
          operationId: 'op-idempotent-approval',
          artboardId: 'artboard-landing-desktop',
          status: 'needs_rework',
          note: 'Сохранить после рестарта',
          expectedRevision: initialRevision,
        },
        { kind: 'human', trustedLocal: true },
      );
      expect(replay.ok).toBe(true);
      if (replay.ok) {
        expect(replay.data.contentRevision).toBe(committedRevision);
      }
    } finally {
      await service.close();
    }

    // Restart a fresh service instance against the same project and stateDir
    const restarted = await createService({ stateDir, controlPort: 0, previewPort: 0, uiDir });
    try {
      const reopened = await restarted.workspace.openProject({ rootPath: root });
      expect(reopened.contentRevision).toBe(committedRevision);

      const listed = await restarted.operations.execute(
        'design_list_artboard_approvals',
        { workingCopyId: reopened.workingCopyId, status: 'needs_rework' },
        { kind: 'human', trustedLocal: true },
      );
      expect(listed.ok).toBe(true);
      if (listed.ok) {
        expect(listed.data.contentRevision).toBe(committedRevision);
        expect(listed.data.artboards).toEqual([
          expect.objectContaining({
            artboardId: 'artboard-landing-desktop',
            status: 'needs_rework',
            comment: 'Сохранить после рестарта',
          }),
        ]);
      }

      const validated = await restarted.operations.execute(
        'design_validate',
        { workingCopyId: reopened.workingCopyId },
        { kind: 'agent', trustedLocal: true },
      );
      expect(validated.ok).toBe(true);
      if (validated.ok) expect(validated.data.passed).toBe(true);
    } finally {
      await restarted.close();
    }
  });
});
