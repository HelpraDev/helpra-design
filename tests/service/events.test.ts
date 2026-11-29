import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLocalGuide } from '../../src/guide/bundle.js';
import { createDemoProject } from '../../src/project/demo.js';
import * as projectPaths from '../../src/project/paths.js';
import * as revisions from '../../src/project/revisions.js';
import { createWorkspaceService, type ProjectWorkspace } from '../../src/project/workspace.js';
import { createControlHandler } from '../../src/service/http.js';

describe('authenticated server event membership', () => {
 const human = 'human_test_token_abcdefghijklmnopqrstuvwxyz', agent = 'agent_test_token_abcdefghijklmnopqrstuvwxyz';
 let directory: string, root: string, workingCopyId: string, origin = '';
 let workspace: ProjectWorkspace, server: Server, handler: ReturnType<typeof createControlHandler>;
 beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'helpra-events-'));
  root = path.join(directory, 'project');
  await createDemoProject(root);
  workspace = await createWorkspaceService({ stateDir: path.join(directory, 'state'), watch: false });
  workingCopyId = (await workspace.openProject({ rootPath: root })).workingCopyId;
  handler = createControlHandler({
   mode: 'server', readGuide: createLocalGuide(), origin: () => origin, previewOrigin: () => 'https://preview.example.invalid',
   token: human, agentToken: agent, workspace, uiDir: directory,
   operations: { listOperations: () => [], execute: async () => { throw new Error('Events must not dispatch operations'); } },
   readResource: async () => { throw new Error('Events must not read resources'); },
  });
  server = createServer((request, response) => { void handler.handle(request, response); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test listener');
  origin = `http://127.0.0.1:${address.port}`;
 });
 afterEach(() => { vi.restoreAllMocks(); });
 afterAll(async () => {
  handler?.close();
  if (server) await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  await workspace?.close();
  await rm(directory, { recursive: true, force: true });
 });
 const events = (query: string, token = human, headers: Record<string, string> = {}) => fetch(`${origin}/api/events${query}`, { headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers } });

 it('opens either authenticated reader stream from registration without loading source', async () => {
  await writeFile(path.join(root, 'design.manifest.json'), '{invalid live source');
  const read = vi.spyOn(projectPaths, 'readProjectBytes');
  const scan = vi.spyOn(revisions, 'scanRevision');
  for (const token of [human, agent]) {
   const response = await events(`?workingCopyId=${workingCopyId}`, token);
   expect(response.status).toBe(200);
   expect(response.headers.get('content-type')).toBe('text/event-stream');
   const reader = response.body?.getReader();
   if (!reader) throw new Error('Missing stream');
   try { expect(new TextDecoder().decode((await reader.read()).value)).toBe(': connected\n\n'); }
   finally { await reader.cancel(); }
  }
  expect(read).not.toHaveBeenCalled();
  expect(scan).not.toHaveBeenCalled();
 });

 it('retains authentication, origin, query and unknown-working-copy failures before subscribing', async () => {
  const subscribe = vi.spyOn(workspace, 'onChange');
  const read = vi.spyOn(projectPaths, 'readProjectBytes');
  for (const token of ['', 'wrong-token']) expect((await events(`?workingCopyId=${workingCopyId}`, token)).status).toBe(401);
  expect((await events(`?workingCopyId=${workingCopyId}`, human, { Origin: 'https://foreign.example.invalid' })).status).toBe(403);
  for (const query of ['', '?workingCopyId=', `?workingCopyId=${workingCopyId}&extra=1`]) expect((await events(query)).status).toBe(400);
  const response = await events('?workingCopyId=wc-unknown');
  expect(response.status).toBe(404);
  expect(await response.json()).toMatchObject({ ok: false, error: { code: 'project_not_registered' } });
  expect(subscribe).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
 });
});
