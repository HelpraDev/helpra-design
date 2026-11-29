import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';
import { artboardSchema, manifestSchema, type WorkspaceEvent } from '../../src/contracts/project.js';
import {
  listScreenTransitionsOutputSchema,
  screenTransitionSchema,
} from '../../src/contracts/screen-transition.js';
import { createDemoProject } from '../../src/project/demo.js';
import { parseFile } from '../../src/project/format.js';
import { historyPrefix, scanRevision } from '../../src/project/revisions.js';
import { createService } from '../../src/service/index.js';

describe('screen transitions schema, fast path, HTTP REST, and MCP tools', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length) {
      const dir = dirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  async function setup() {
    const directory = await mkdtemp(path.join(tmpdir(), 'helpra-screen-transitions-'));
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

  it('validates transition schemas and preserves backwards compatibility with artboards without transitions', async () => {
    const { root, service } = await setup();
    try {
      const raw = JSON.parse(
        await readFile(path.join(root, 'canvases/landing/pages/main/artboards/desktop/artboard.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect(raw.transitions).toBeUndefined();
      expect(artboardSchema.safeParse(raw).success).toBe(true);

      expect(
        artboardSchema.safeParse({
          ...raw,
          transitions: [{ id: 'tr-1', nodeId: 'hero-primary', targetArtboardId: 'artboard-app-desktop', label: 'Open app' }],
        }).success,
      ).toBe(true);

      expect(screenTransitionSchema.safeParse({ id: 'tr-bad', targetArtboardId: 'artboard-app-desktop' }).success).toBe(false);
    } finally {
      await service.close();
    }
  });

  it('commits single and batch transitions on the fast path without preview invalidation or snapshot bloat', async () => {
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

      // Single transition via domain operation
      const first = await service.operations.execute(
        'design_set_screen_transitions',
        {
          workingCopyId,
          operationId: 'op-tr-1',
          expectedRevision: initialRevision,
          artboardId: 'artboard-landing-desktop',
          nodeId: 'hero-primary-control',
          targetArtboardId: 'artboard-app-desktop',
          label: 'Открыть приложение',
        },
        { kind: 'human', trustedLocal: true },
      );
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.data.previousRevision).toBe(initialRevision);
      expect(first.data.contentRevision).not.toBe(initialRevision);
      expect(first.data.impact.artboardIds).toEqual([]);
      expect(first.data.changedPaths).toEqual(['canvases/landing/pages/main/artboards/desktop/artboard.json']);
      expect(first.data.transitions).toHaveLength(1);
      const trId = first.data.transitions[0]?.id;
      expect(trId).toBeDefined();

      // Idempotent replay with same operationId
      const replay = await service.operations.execute(
        'design_set_screen_transitions',
        {
          workingCopyId,
          operationId: 'op-tr-1',
          expectedRevision: initialRevision,
          artboardId: 'artboard-landing-desktop',
          nodeId: 'hero-primary-control',
          targetArtboardId: 'artboard-app-desktop',
          label: 'Открыть приложение',
        },
        { kind: 'human', trustedLocal: true },
      );
      expect(replay.ok).toBe(true);
      if (replay.ok) expect(replay.data.contentRevision).toBe(first.data.contentRevision);

      // Optimistic revision conflict check
      const conflict = await service.operations.execute(
        'design_set_screen_transitions',
        {
          workingCopyId,
          expectedRevision: initialRevision,
          artboardId: 'artboard-landing-desktop',
          nodeId: 'hero-secondary-control',
          targetArtboardId: 'artboard-admin-desktop',
        },
        { kind: 'human', trustedLocal: true },
      );
      expect(conflict.ok).toBe(false);
      if (!conflict.ok) expect(conflict.error.code).toBe('source_conflict');

      // Self-transition rejected
      const selfLoop = await service.operations.execute(
        'design_set_screen_transitions',
        {
          workingCopyId,
          expectedRevision: first.data.contentRevision,
          artboardId: 'artboard-landing-desktop',
          nodeId: 'hero-secondary-control',
          targetArtboardId: 'artboard-landing-desktop',
        },
        { kind: 'human', trustedLocal: true },
      );
      expect(selfLoop.ok).toBe(false);
      if (!selfLoop.ok) expect(selfLoop.error.code).toBe('invalid_input');

      // Unknown target rejected
      const unknownTarget = await service.operations.execute(
        'design_set_screen_transitions',
        {
          workingCopyId,
          expectedRevision: first.data.contentRevision,
          artboardId: 'artboard-landing-desktop',
          nodeId: 'hero-secondary-control',
          targetArtboardId: 'artboard-does-not-exist',
        },
        { kind: 'human', trustedLocal: true },
      );
      expect(unknownTarget.ok).toBe(false);
      if (!unknownTarget.ok) expect(unknownTarget.error.code).toBe('missing_reference');

      // Batch update across multiple artboards via HTTP PATCH
      const batchRes = await fetch(`${service.controlOrigin}/api/working-copies/${workingCopyId}/transitions`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${service.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedRevision: first.data.contentRevision,
          transitions: [
            {
              artboardId: 'artboard-landing-desktop',
              selector: 'header > a.brand',
              targetArtboardId: 'artboard-landing-mobile',
            },
            {
              artboardId: 'artboard-app-desktop',
              nodeId: 'settings-control',
              targetArtboardId: 'artboard-admin-desktop',
            },
          ],
        }),
      });
      expect(batchRes.status).toBe(200);
      const batchJson = (await batchRes.json()) as { ok: true; data: { contentRevision: string; impact: { artboardIds: string[] }; transitions: unknown[] } };
      expect(batchJson.ok).toBe(true);
      expect(batchJson.data.impact.artboardIds).toEqual([]);
      let rev = batchJson.data.contentRevision;

      // List via HTTP GET with filters
      const listAll = await fetch(`${service.controlOrigin}/api/working-copies/${workingCopyId}/transitions`, {
        headers: { Authorization: `Bearer ${service.token}` },
      });
      expect(listAll.status).toBe(200);
      const listBody = (await listAll.json()) as { ok: true; data: unknown };
      const parsedAll = listScreenTransitionsOutputSchema.parse(listBody.data);
      expect(parsedAll.total).toBe(3);

      const listFiltered = await fetch(
        `${service.controlOrigin}/api/working-copies/${workingCopyId}/transitions?artboardId=artboard-app-desktop`,
        { headers: { Authorization: `Bearer ${service.token}` } },
      );
      const parsedFiltered = listScreenTransitionsOutputSchema.parse(
        ((await listFiltered.json()) as { ok: true; data: unknown }).data,
      );
      expect(parsedFiltered.total).toBe(1);
      expect(parsedFiltered.transitions[0]?.targetArtboardId).toBe('artboard-admin-desktop');

      // Delete via HTTP DELETE
      const delRes = await fetch(
        `${service.controlOrigin}/api/working-copies/${workingCopyId}/artboards/artboard-landing-desktop/transitions/${trId}`,
        { method: 'DELETE', headers: { Authorization: `Bearer ${service.token}` } },
      );
      expect(delRes.status).toBe(200);
      const delJson = (await delRes.json()) as { ok: true; data: { contentRevision: string } };
      rev = delJson.data.contentRevision;

      // Zero preview-invalidated events; only project-changed events with transitionUpdates
      expect(events.filter((e) => e.type === 'preview-invalidated')).toEqual([]);
      const changedEvents = events.filter((e) => e.type === 'project-changed');
      expect(changedEvents).toHaveLength(3);
      expect(changedEvents.every((e) => e.type === 'project-changed' && Boolean(e.transitionUpdates?.length))).toBe(true);

      // Incremental contentRevision matches fresh scanRevision bit-for-bit
      const manifest = await parseFile(root, 'design.manifest.json', manifestSchema);
      const scanned = await scanRevision(root, manifest);
      expect(rev).toBe(scanned.contentRevision);

      // No snapshot bloat
      const historyEntries = await readdir(path.join(root, '.system/history'));
      expect(historyEntries).not.toContain(rev.slice(7));
      expect(historyEntries).toContain(historyPrefix(initialRevision).split('/').at(-1));

      // Watcher suppresses our self-writes
      events.length = 0;
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(events).toEqual([]);
    } finally {
      unsub();
      await service.close();
    }
  });

  it('exposes design_list_screen_transitions and design_set_screen_transitions over MCP stdio', async () => {
    const { service, workingCopyId, initialRevision } = await setup();
    const mcpClient = new Client({ name: 'transitions-test-agent', version: '1.0.0' });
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

    try {
      const tools = await mcpClient.listTools();
      const listTool = tools.tools.find((t) => t.name === 'design_list_screen_transitions');
      const setTool = tools.tools.find((t) => t.name === 'design_set_screen_transitions');
      expect(listTool?.annotations?.readOnlyHint).toBe(true);
      expect(setTool).toBeDefined();

      const setResult = await mcpClient.callTool({
        name: 'design_set_screen_transitions',
        arguments: {
          workingCopyId,
          expectedRevision: initialRevision,
          transitions: [
            {
              artboardId: 'artboard-landing-desktop',
              nodeId: 'hero-primary',
              targetArtboardId: 'artboard-app-desktop',
              label: 'Go to App',
            },
          ],
        },
      });
      expect(setResult.isError).not.toBe(true);

      const listResult = await mcpClient.callTool({
        name: 'design_list_screen_transitions',
        arguments: { workingCopyId },
      });
      expect(listResult.isError).not.toBe(true);
      const parsed = listScreenTransitionsOutputSchema.parse(
        (listResult.structuredContent as { data?: unknown } | undefined)?.data ??
          JSON.parse((listResult.content as { text: string }[])[0]?.text ?? '{}').data,
      );
      expect(parsed.total).toBe(1);
      expect(parsed.transitions[0]).toMatchObject({
        artboardId: 'artboard-landing-desktop',
        nodeId: 'hero-primary',
        targetArtboardId: 'artboard-app-desktop',
        targetArtboardName: 'app desktop',
        targetExists: true,
        label: 'Go to App',
      });
    } finally {
      await mcpClient.close();
      await service.close();
    }
  });
});
