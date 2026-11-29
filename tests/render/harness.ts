import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer, type Server } from 'node:http';
import { createDemoProject, createWorkspaceService } from '../../src/project/index.js';
import { loadProject } from '../../src/project/format.js';
import { createRendererService } from '../../src/render/index.js';

async function listen(server: Server): Promise<string> {
 await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
 const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test port');
 return `http://127.0.0.1:${address.port}`;
}
export async function renderHarness(prepare?: (root: string) => Promise<void>) {
 const dir = await mkdtemp(path.join(tmpdir(), 'helpra-render-'));
 const root = path.join(dir, 'project'); await createDemoProject(root);
 await prepare?.(root);
 const workspace = await createWorkspaceService({ stateDir: path.join(dir, 'registry'), watch: false });
 const project = await workspace.openProject({ rootPath: root });
 const renderer = createRendererService({ workspace, stateDir: path.join(dir, 'renderer') });
 const preview = createServer((req, res) => { void renderer.handlePreview(req, res); });
 const previewOrigin = await listen(preview);
 const control = createServer((_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><body><main id="mount"></main></body>'); });
 const controlOrigin = await listen(control);
 renderer.setOrigins({ previewOrigin, controlOrigin });
 const { topology } = await loadProject(root);
 return { dir, root, workspace, project, renderer, previewOrigin, controlOrigin, topology,
  async close() { await renderer.close(); await workspace.close(); await Promise.all([new Promise<void>((resolve) => preview.close(() => resolve())), new Promise<void>((resolve) => control.close(() => resolve()))]); await rm(dir, { recursive: true, force: true }); },
 };
}
