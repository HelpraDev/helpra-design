import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { createDemoProject, createWorkspaceService } from '../../src/project/index.js';
import { createDesignService } from '../../src/system/service.js';
import { getContext } from '../../src/service/context.js';
import { acquireSourceLock } from '../../src/project/locks.js';

test('a restored external edit triggers background watcher scans after an invalid context request has finished', async () => {
 const directory = await mkdtemp(join(tmpdir(), 'helpra-watch-request-'));
 const root = join(directory, 'project');
 await createDemoProject(root);
 const workspace = await createWorkspaceService({ stateDir: join(directory, 'state') });
 try {
  const project = await workspace.openProject({ rootPath: root });
  // Let the actual chokidar initial subscription finish before the external edit.
  await new Promise(resolve => setTimeout(resolve, 500));
  const file = join(root, 'src/landing.html'), original = await readFile(file);
  const release = await acquireSourceLock(root);
  try { await writeFile(file, Buffer.concat([original, Buffer.from('\n<!-- transient external edit -->')])); await writeFile(file, original); }
  finally { await release(); }
  const revision = workspace.revision.bind(workspace);
  let active = 0, watcherCalls = 0, otherCalls = 0;
  const spy = vi.spyOn(workspace, 'revision').mockImplementation(async id => {
   if (new Error().stack?.includes('src/project/watch.ts')) watcherCalls++;
   else otherCalls++;
   active++;
   try { return await revision(id); } finally { active--; }
  });
  await expect(getContext(workspace, createDesignService(workspace), {
   workingCopyId: project.workingCopyId, detail: 'topology', cursor: 'not-a-cursor',
  })).rejects.toMatchObject({ code: 'invalid_input' });
  const callsWhenRequestEnded = spy.mock.calls.length;
  expect(callsWhenRequestEnded).toBe(0);
  await vi.waitFor(() => { expect(watcherCalls).toBeGreaterThanOrEqual(2); expect(active).toBe(0); }, { timeout: 5000 });
  expect(otherCalls).toBe(0);
  expect((await revision(project.workingCopyId)).contentRevision).toBe(project.contentRevision);
  expect(await readFile(file)).toEqual(original);
  console.info(JSON.stringify({ callsWhenRequestEnded, watcherCalls, otherCalls, restoredRevision: true }));
  spy.mockRestore();
 } finally { vi.restoreAllMocks(); await workspace.close(); await rm(directory, { recursive: true, force: true }); }
}, 15000);
