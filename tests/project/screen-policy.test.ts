import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SCREEN_CONSTANTS_PATH } from '../../src/contracts/screen-constants.js';
import type { ApplyChangesInput } from '../../src/contracts/project.js';
import { getTopology } from '../../src/project/format.js';
import { hashBytes } from '../../src/project/paths.js';
import { createWorkspaceService } from '../../src/project/workspace.js';
import { DesignValidation } from '../../src/system/validation.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

it('enforces component and style sources in a file transaction and in project validation', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'screen-sources-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'project');
  const ws = await createWorkspaceService({ stateDir: path.join(dir, 'state'), watch: false });
  cleanup.push(() => ws.close());
  const { workingCopyId } = await ws.openProject({ rootPath: root, create: true });
  let operation = 0;
  const request = async () => ({ workingCopyId, operationId: 'screens-' + ++operation, expectedRevision: (await ws.revision(workingCopyId)).contentRevision });
  const page = (await getTopology(ws, workingCopyId)).pages[0]!.value.id;
  await ws.mutateTopology({ ...await request(), kind: 'create', entity: 'artboard', parentId: page,
    value: { composition: { schemaVersion: 1, body: [{ use: 'helpra.heading', slots: [['Пример']] }] } } });
  const board = (await getTopology(ws, workingCopyId)).artboards[0]!.value;
  const file = board.entrypoint.path;
  async function apply(changes: Record<string, string | null>, scope: ApplyChangesInput['changeScope'] = { kind: 'project' }) {
    const revision = await ws.revision(workingCopyId);
    return ws.applyFiles({ ...await request(), changeScope: scope, changes: Object.entries(changes).map(([path, content]) => ({
      path, content, expectedHash: revision.files.find(f => f.path === path)?.hash ?? null,
    })) });
  }

  await expect(apply({ [file]: '<h1>Самостоятельная вёрстка</h1>' })).rejects.toMatchObject({ code: 'screen_output_mismatch' });
  const css = 'src/screens/demo.css';
  const template = css + '.tokens.json';
  const existing = await readFile(path.join(root, SCREEN_CONSTANTS_PATH), 'utf8').catch(() => '{}');
  const constants = { ...JSON.parse(existing), 'demo.radius': '8px' };
  await apply({ [SCREEN_CONSTANTS_PATH]: JSON.stringify(constants), [css]: '.card{border-radius:8px}',
    [template]: JSON.stringify({ schemaVersion: 1, template: '.card{border-radius:[[hd-token:demo.radius]]}' }) });
  const update = JSON.stringify({ ...constants, 'demo.radius': '10px' });
  await expect(apply({ [SCREEN_CONSTANTS_PATH]: update }, { kind: 'artboard', artboardId: board.id }))
    .rejects.toMatchObject({ code: 'invalid_screen_composition' });
  await expect(apply({ [SCREEN_CONSTANTS_PATH]: update })).rejects.toMatchObject({ code: 'screen_output_mismatch' });
  await expect(apply({ [template]: null })).rejects.toMatchObject({ code: 'invalid_screen_composition' });
  await apply({ [SCREEN_CONSTANTS_PATH]: update, [css]: '.card{border-radius:10px}' });
  expect(hashBytes(await readFile(path.join(root, css)))).toBe(hashBytes('.card{border-radius:10px}'));

  await writeFile(path.join(root, file), '<main>Изменено в файле</main>');
  const validation = await new DesignValidation(ws).validate({ workingCopyId });
  expect(validation.passed).toBe(false);
  expect(validation.checks.flatMap(check => check.diagnostics)).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: 'screen_output_mismatch', path: file }),
  ]));
});
