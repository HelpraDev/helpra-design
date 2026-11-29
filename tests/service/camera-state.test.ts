import { expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createService } from '../../src/service/index.js';
import { createDemoProject } from '../../src/project/index.js';
import { operationSchemas } from '../../src/contracts/operations.js';
import { uiSessionHeader } from '../../src/contracts/ui-session.js';

test('camera and selection persist per browser session across restart, outside the registry', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'helpra-camera-'));
  const root = path.join(directory, 'project'), stateDir = path.join(directory, 'state');
  await createDemoProject(root);
  const sessionOne = randomUUID(), sessionTwo = randomUUID();
  let service = await createService({ stateDir });
  const call = async (operation: string, input: unknown, session?: string) => {
    const response = await fetch(`${service.controlOrigin}/api/operations/${operation}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(session ? { [uiSessionHeader]: session } : {}) },
      body: JSON.stringify(input),
    });
    return response.json();
  };
  try {
    const project = await service.workspace.openProject({ rootPath: root });
    const { workingCopyId } = project;
    const camera = { x: -240, y: 75, zoom: 0.001 };
    const first = { camera, selectedIds: ['canvas-landing'], pageId: 'page-landing' };
    const second = { camera: { x: 30, y: 500, zoom: 2 }, selectedIds: ['canvas-app'], pageId: 'page-app' };
    const registry = path.join(stateDir, 'registry.json');
    const before = await readFile(registry, 'utf8');
    for (const [session, state] of [[sessionOne, first], [sessionTwo, second]] as const) {
      expect(await call('design_save_ui_state', { workingCopyId, ...state }, session))
        .toMatchObject({ ok: true, data: { uiState: state } });
    }
    expect(await readFile(registry, 'utf8')).toBe(before);
    expect(await readdir(path.join(stateDir, 'ui-sessions'))).toHaveLength(2);
    expect(await call('design_list_projects', {}, '../../registry.json'))
      .toMatchObject({ ok: false, error: { code: 'invalid_input' } });

    await service.close();
    service = await createService({ stateDir });
    for (const [session, state] of [[sessionOne, first], [sessionTwo, second]] as const) {
      expect(await call('design_list_projects', {}, session))
        .toMatchObject({ ok: true, data: { projects: [{ workingCopyId, uiState: state }] } });
    }
    const isolated = await call('design_list_projects', {}, randomUUID());
    expect(isolated).toMatchObject({ ok: true, data: { projects: [{ workingCopyId }] } });
    expect(isolated.data.projects[0]).not.toHaveProperty('uiState');
    for (const zoom of [0, 0.0009, 8.01]) expect(operationSchemas.design_save_ui_state.safeParse({ workingCopyId, ...first, camera: { ...camera, zoom } }).success).toBe(false);
  } finally { await service.close(); await rm(directory, { recursive: true, force: true }); }
});
