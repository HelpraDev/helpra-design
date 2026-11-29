import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  artboardApprovalSchema,
  listArtboardApprovalsOutputSchema,
} from '../../src/contracts/artboard-approval.js';
import { artboardSchema } from '../../src/contracts/project.js';
import { createDemoProject } from '../../src/project/demo.js';
import { createService } from '../../src/service/index.js';
import { validatePublication } from '../../src/publication/validate.js';
import { serverFixture } from './server-harness.js';

const setApprovalResponseSchema = z.object({
  workingCopyId: z.string(),
  previousRevision: z.string(),
  contentRevision: z.string(),
  changedPaths: z.array(z.string()),
  updated: listArtboardApprovalsOutputSchema.shape.artboards,
  counts: listArtboardApprovalsOutputSchema.shape.counts,
}).passthrough();

describe('artboard approval 4-status schema, HTTP REST, MCP stdio, filtering, context/brief & publication', () => {
  let directory: string;
  let root: string;
  let workingCopyId: string;
  let service: Awaited<ReturnType<typeof createService>>;
  let mcpClient: Client;

  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'helpra-artboard-approvals-'));
    root = path.join(directory, 'project');
    await createDemoProject(root);
    const uiDir = path.join(directory, 'ui');
    await mkdir(uiDir);
    await writeFile(path.join(uiDir, 'index.html'), '<!doctype html><title>Test</title>');
    service = await createService({
      stateDir: path.join(directory, 'state'),
      controlPort: 0,
      previewPort: 0,
      uiDir,
    });
    workingCopyId = (await service.workspace.openProject({ rootPath: root })).workingCopyId;
    mcpClient = new Client({ name: 'approval-test-agent', version: '1.0.0' });
    await mcpClient.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ['--import', 'tsx', 'src/service/stdio.ts'],
        cwd: process.cwd(),
        env: {
          PATH: process.env.PATH ?? '',
          DESIGN_CONTROL_ORIGIN: service.controlOrigin,
          DESIGN_AGENT_TOKEN: service.agentToken,
        },
        stderr: 'pipe',
      }),
    );
  });

  afterAll(async () => {
    await mcpClient?.close();
    await service?.close();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it('keeps existing artboards without approval valid, supports all 4 statuses, and rejects malformed values', async () => {
    const raw = JSON.parse(
      await readFile(path.join(root, 'canvases/landing/pages/main/artboards/desktop/artboard.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(raw.approval).toBeUndefined();
    expect(artboardSchema.safeParse(raw).success).toBe(true);

    for (const status of ['pending_approval', 'in_progress', 'needs_rework', 'approved'] as const) {
      expect(
        artboardSchema.safeParse({
          ...raw,
          approval: {
            status,
            updatedAt: '2026-11-25T23:35:00.000Z',
            updatedBy: 'agent',
            note: `Status ${status}`,
          },
        }).success,
      ).toBe(true);
    }

    expect(
      artboardApprovalSchema.safeParse({
        status: 'invalid_status',
        updatedAt: '2026-11-25T23:35:00.000Z',
      }).success,
    ).toBe(false);

    expect(
      artboardApprovalSchema.safeParse({
        status: 'approved',
        updatedAt: 'not-a-datetime',
      }).success,
    ).toBe(false);

    expect(
      artboardApprovalSchema.safeParse({
        status: 'in_progress',
        updatedAt: '2026-11-25T23:35:00.000Z',
        extraField: true,
      }).success,
    ).toBe(false);
  });

  it('supports all 4 statuses, array/search/page/canvas filtering, context/brief exposure, null reset and events', async () => {
    const events: string[] = [];
    const unsubscribe = service.workspace.onChange((event) => {
      if (event.type === 'project-changed') events.push(event.contentRevision);
    });

    try {
      const initial = await service.operations.execute(
        'design_list_artboard_approvals',
        { workingCopyId },
        { kind: 'human', trustedLocal: true },
      );
      expect(initial.ok).toBe(true);
      if (!initial.ok) return;
      expect(initial.data.counts).toEqual({
        pending_approval: 0,
        in_progress: 9,
        needs_rework: 0,
        approved: 0,
        total: 9,
      });
      // Untouched artboards default to effective status 'in_progress' with explicitStatus: null
      expect(initial.data.artboards[0]).toMatchObject({
        status: 'in_progress',
        explicitStatus: null,
        comment: null,
        updatedAt: null,
        updatedBy: null,
      });

      // Batch update via MCP tool as agent
      const tools = await mcpClient.listTools();
      const listTool = tools.tools.find((t) => t.name === 'design_list_artboard_approvals');
      const setTool = tools.tools.find((t) => t.name === 'design_set_artboard_approval');
      expect(listTool?.annotations?.readOnlyHint).toBe(true);
      expect(setTool).toBeDefined();

      const batchCall = await mcpClient.callTool({
        name: 'design_set_artboard_approval',
        arguments: {
          workingCopyId,
          artboardIds: ['artboard-landing-desktop', 'artboard-app-desktop'],
          status: 'pending_approval',
          comment: 'Готово к ревью: обновлена правая панель',
          expectedRevision: initial.data.contentRevision,
        },
      });
      const batchText = (batchCall.content as Array<{ type: string; text?: string }>).find((c) => c.type === 'text')?.text;
      expect(batchText).toBeDefined();
      const batchEnvelope = z.object({ ok: z.literal(true), data: setApprovalResponseSchema }).parse(JSON.parse(batchText!));
      expect(batchEnvelope.data.counts).toEqual({
        pending_approval: 2,
        in_progress: 7,
        needs_rework: 0,
        approved: 0,
        total: 9,
      });
      expect(batchEnvelope.data.updated).toHaveLength(2);
      expect(batchEnvelope.data.updated[0]).toMatchObject({
        status: 'pending_approval',
        explicitStatus: 'pending_approval',
        comment: 'Готово к ревью: обновлена правая панель',
        updatedBy: 'agent',
      });
      expect(events).toContain(batchEnvelope.data.contentRevision);

      // Stale review revision fails independently of the source revision
      const staleRes = await service.operations.execute(
        'design_set_artboard_approval',
        {
          workingCopyId,
          artboardId: 'artboard-landing-desktop',
          status: 'approved',
          expectedRevision: initial.data.contentRevision,
          expectedReviewRevision: initial.data.reviewRevision,
        },
        { kind: 'human', trustedLocal: true },
      );
      expect(staleRes).toMatchObject({ ok: false, error: { code: 'review_conflict' } });

      // Transition: needs_rework -> explicit in_progress on admin desktop
      const reworkRes = await fetch(
        `${service.controlOrigin}/api/working-copies/${workingCopyId}/artboards/artboard-admin-desktop/approval`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${service.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'needs_rework', note: 'Увеличить отступ заголовка' }),
        },
      );
      expect(reworkRes.status).toBe(200);

      // Mark artboard-app-mobile explicitly in_progress with comment
      const inProgressRes = await fetch(
        `${service.controlOrigin}/api/working-copies/${workingCopyId}/artboards/artboard-app-mobile/approval`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${service.agentToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'in_progress', comment: 'Агент дорабатывает мобильную сетку' }),
        },
      );
      expect(inProgressRes.status).toBe(200);
      const inProgressBody = z.object({ ok: z.literal(true), data: setApprovalResponseSchema }).parse(await inProgressRes.json());
      expect(inProgressBody.data.updated[0]).toMatchObject({
        artboardId: 'artboard-app-mobile',
        status: 'in_progress',
        explicitStatus: 'in_progress',
        comment: 'Агент дорабатывает мобильную сетку',
        updatedBy: 'agent',
      });

      // Approve landing desktop
      const approveRes = await fetch(
        `${service.controlOrigin}/api/working-copies/${workingCopyId}/artboards/artboard-landing-desktop/approval`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${service.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'approved' }),
        },
      );
      expect(approveRes.status).toBe(200);

      // Multi-status filter + search filter via HTTP REST GET
      const multiStatusRes = await fetch(
        `${service.controlOrigin}/api/working-copies/${workingCopyId}/approvals?status=pending_approval,needs_rework`,
        { headers: { Authorization: `Bearer ${service.agentToken}` } },
      );
      expect(multiStatusRes.status).toBe(200);
      const multiBody = z.object({ ok: z.literal(true), data: listArtboardApprovalsOutputSchema }).parse(await multiStatusRes.json());
      expect(multiBody.data.artboards.map((a) => a.artboardId)).toEqual([
        'artboard-app-desktop',
        'artboard-admin-desktop',
      ]);
      expect(multiBody.data.counts).toEqual({
        pending_approval: 1,
        in_progress: 6,
        needs_rework: 1,
        approved: 1,
        total: 9,
      });

      // MCP filter with status array + search query
      const mcpListCall = await mcpClient.callTool({
        name: 'design_list_artboard_approvals',
        arguments: {
          workingCopyId,
          status: ['in_progress', 'needs_rework'],
          search: 'мобильную сетку',
        },
      });
      const mcpListText = (mcpListCall.content as Array<{ type: string; text?: string }>).find((c) => c.type === 'text')?.text;
      const mcpListBody = z.object({ ok: z.literal(true), data: listArtboardApprovalsOutputSchema }).parse(JSON.parse(mcpListText!));
      expect(mcpListBody.data.artboards.map((a) => a.artboardId)).toEqual(['artboard-app-mobile']);

      // Context topology & Project Brief immediately surface approval counts and artboard statuses
      const contextRes = await service.operations.execute(
        'design_get_context',
        { workingCopyId, detail: 'topology', limit: 200 },
        { kind: 'agent', trustedLocal: true },
      );
      expect(contextRes.ok).toBe(true);
      if (contextRes.ok) {
        expect(contextRes.data.approvalCounts).toEqual({
          pending_approval: 1,
          in_progress: 6,
          needs_rework: 1,
          approved: 1,
          total: 9,
        });
        const adminBoard = contextRes.data.topology?.artboards.find((a) => a.value.id === 'artboard-admin-desktop');
        expect(adminBoard?.value.approval?.status).toBe('needs_rework');
      }

      const briefRes = await service.operations.execute(
        'design_get_project_brief',
        { workingCopyId, view: 'legacy' },
        { kind: 'agent', trustedLocal: true },
      );
      expect(briefRes.ok).toBe(true);
      if (briefRes.ok && "sampleScreens" in briefRes.data) {
        expect(briefRes.data.project.approvalCounts).toEqual({
          pending_approval: 1,
          in_progress: 6,
          needs_rework: 1,
          approved: 1,
          total: 9,
        });
        expect(briefRes.data.sampleScreens.every((screen) => screen.approvalStatus !== undefined)).toBe(true);
      }

      // Invalid status returns 400 invalid_input; unknown artboard returns 404 missing_reference
      const invalidRes = await fetch(
        `${service.controlOrigin}/api/working-copies/${workingCopyId}/artboards/artboard-landing-desktop/approval`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${service.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'shipped' }),
        },
      );
      expect(invalidRes.status).toBe(400);
      expect(await invalidRes.json()).toMatchObject({ ok: false, error: { code: 'invalid_input' } });

      const missingRes = await fetch(
        `${service.controlOrigin}/api/working-copies/${workingCopyId}/artboards/artboard-does-not-exist/approval`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${service.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'approved' }),
        },
      );
      expect(missingRes.status).toBe(404);
      expect(await missingRes.json()).toMatchObject({ ok: false, error: { code: 'missing_reference' } });

      // design_validate passes with all 4 approval statuses present
      const validation = await service.operations.execute(
        'design_validate',
        { workingCopyId },
        { kind: 'agent', trustedLocal: true },
      );
      expect(validation.ok).toBe(true);
      if (validation.ok) expect(validation.data.passed).toBe(true);

      // Reset status to null removes approval field completely from artboard.json
      const resetRes = await fetch(
        `${service.controlOrigin}/api/working-copies/${workingCopyId}/artboards/artboard-landing-desktop/approval`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${service.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: null }),
        },
      );
      expect(resetRes.status).toBe(200);
      const resetDisk = JSON.parse(
        await readFile(path.join(root, 'canvases/landing/pages/main/artboards/desktop/artboard.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect('approval' in resetDisk).toBe(false);
    } finally {
      unsubscribe();
    }
  });

  it('validates published catalog containing artboard approval metadata via validatePublication', async () => {
    const fixture = await serverFixture(async (catalogRoot, catalog) => {
      if (catalog !== 'works') return;
      const boardPath = path.join(catalogRoot, 'canvases/landing/pages/main/artboards/desktop/artboard.json');
      const original = JSON.parse(await readFile(boardPath, 'utf8')) as Record<string, unknown>;
      await writeFile(
        boardPath,
        JSON.stringify(
          {
            ...original,
            approval: {
              status: 'in_progress',
              updatedAt: '2026-11-25T23:35:00.000Z',
              updatedBy: 'agent',
              note: 'Готовится к ревью',
            },
          },
          null,
          2,
        ),
      );
    });
    try {
      const receipt = await validatePublication(fixture.roots.works, fixture.works.projectId);
      expect(receipt.topology.artboards).toBeGreaterThan(0);

      // Tampering with invalid approval status fails publication validation
      const boardPath = path.join(fixture.roots.works, 'canvases/landing/pages/main/artboards/desktop/artboard.json');
      const original = JSON.parse(await readFile(boardPath, 'utf8')) as Record<string, unknown>;
      await writeFile(
        boardPath,
        JSON.stringify({ ...original, approval: { status: 'bogus', updatedAt: '2026-11-25T23:35:00.000Z' } }, null, 2),
      );
      await expect(validatePublication(fixture.roots.works, fixture.works.projectId)).rejects.toMatchObject({
        code: 'invalid_input',
      });
    } finally {
      await rm(fixture.directory, { recursive: true, force: true });
    }
  });
});
