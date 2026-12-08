import { utimesSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createDemoProject } from '../../src/project/demo.js';
import { loadProject } from '../../src/project/format.js';
import { git, inspectGit, inspectGitRepository } from '../../src/project/git.js';
import {
  buildLiveVerificationFromTrace,
  createLiveScanTrace,
  hasLiveTraceConflict,
  recordLiveTraceFile,
  verifyLiveSnapshot,
} from '../../src/project/live-cache-verify.js';
import { readProjectFile } from '../../src/project/paths.js';
import { scanRevision, sourcePaths } from '../../src/project/revisions.js';
import { readSnapshotTopology, readTopologyDescriptors } from '../../src/project/snapshot-topology.js';
import { createWorkspaceService } from '../../src/project/workspace.js';
import { createOperations } from '../../src/service/operations.js';
import { publicAssetPolicy } from '../../src/service/external/public-assets.js';
import { UiAssetCache } from '../../src/service/ui-asset-cache.js';
import { createConcurrencyLimiter } from '../../src/shared/concurrency.js';
import { DesignClient } from '../../src/ui/api.js';
import { ExternalRequestScope, bindExternalRequests } from '../../src/ui/external/session-transport.js';
import { loadDrawingFontsCss, setDrawingFontsLoaderForTest } from '../../src/ui/drawing/drawingTextImage.js';
import { createRetryableLazy, isDynamicImportFetchError } from '../../src/ui/lazyViews.js';
import { localized } from '../../src/ui/localizedCopy.js';
import { SearchBudget } from '../../src/search/budget.js';
import { hashBytes } from '../../src/project/paths.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  setDrawingFontsLoaderForTest(undefined);
  vi.restoreAllMocks();
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('Round 1 review fixes — server, caches, concurrency, HTTP, API, fonts', () => {
  it('#1 tracks empty descendant directories and invalidates workspace.revision() immediately', async () => {
    const dir = await makeTempDir('helpra-fix-empty-dir-');
    const root = path.join(dir, 'project');
    await createDemoProject(root);
    await mkdir(path.join(root, 'src', 'empty'), { recursive: true });
    await delay(250);

    const workspace = await createWorkspaceService({ stateDir: path.join(dir, 'state'), watch: true });
    try {
      const opened = await workspace.openProject({ rootPath: root });
      const revBefore = await workspace.revision(opened.workingCopyId);
      await writeFile(path.join(root, 'src', 'empty', 'additional.html'), '<!doctype html><div>new</div>');
      const revAfter = await workspace.revision(opened.workingCopyId);
      expect(revAfter.contentRevision).not.toBe(revBefore.contentRevision);
      expect(revAfter.files.some((file) => file.path === 'src/empty/additional.html')).toBe(true);
    } finally {
      await workspace.close();
    }
  });

  it('#2 binds verification stats to scan reads and rejects cache publication after a post-scan edit', async () => {
    const root = await makeTempDir('helpra-fix-read-bound-');
    await createDemoProject(root);
    await delay(250);

    const loaded = await loadProject(root);
    const trace = createLiveScanTrace();
    const rev = await scanRevision(root, loaded.manifest, undefined, undefined, undefined, { loaded, trace });

    // Edit file AFTER scan and wait >200ms so the new file is no longer racy.
    await writeFile(path.join(root, 'src', 'landing.html'), '<!doctype html><body>mutated post-scan</body>');
    await delay(250);

    // Verification MUST notice the read-time stat no longer matches the live tree and refuse to publish.
    const verification = await buildLiveVerificationFromTrace(root, trace, rev.files);
    expect(verification).toBeUndefined();

    // And an untouched tree produces a valid verification that passes verifyLiveSnapshot.
    const loaded2 = await loadProject(root);
    const trace2 = createLiveScanTrace();
    const rev2 = await scanRevision(root, loaded2.manifest, undefined, undefined, undefined, { loaded: loaded2, trace: trace2 });
    const v2 = await buildLiveVerificationFromTrace(root, trace2, rev2.files);
    expect(v2).toBeDefined();
    if (v2) expect(await verifyLiveSnapshot(root, v2)).toBe(true);
  });

  it('#3 & #4 invalidates inspectGitRepository on worktree config edits, chained symrefs, and handles symlinked HEAD safely', async () => {
    const dir = await makeTempDir('helpra-fix-git-');
    await git(['-C', dir, 'init', '-b', 'main']);
    await git(['-C', dir, 'config', 'user.email', 'test@example.com']);
    await git(['-C', dir, 'config', 'user.name', 'Test User']);
    await git(['-C', dir, 'config', 'extensions.worktreeConfig', 'true']);
    await git(['-C', dir, 'remote', 'add', 'origin', 'https://example.invalid/base.git']);
    await writeFile(path.join(dir, 'file.txt'), 'v1\n');
    await git(['-C', dir, 'add', 'file.txt']);
    await git(['-C', dir, 'commit', '-m', 'c1']);
    await delay(250);

    const repo1 = await inspectGitRepository(dir);
    expect(repo1.remote).toBe('https://example.invalid/base.git');

    // Standard per-worktree config edit must invalidate cache immediately.
    await git(['-C', dir, 'config', '--worktree', 'remote.origin.url', 'https://example.invalid/worktree.git']);
    const repo2 = await inspectGitRepository(dir);
    expect(repo2.remote).toBe('https://example.invalid/worktree.git');

    // Two-level symbolic ref chain: HEAD -> refs/heads/alias -> refs/heads/main
    await git(['-C', dir, 'symbolic-ref', 'refs/heads/alias', 'refs/heads/main']);
    await git(['-C', dir, 'symbolic-ref', 'HEAD', 'refs/heads/alias']);
    await delay(250);
    const chain1 = await inspectGit(dir);
    expect(chain1.gitCommit).toBe(repo1.gitCommit);

    await writeFile(path.join(dir, 'file.txt'), 'v2\n');
    await git(['-C', dir, 'add', 'file.txt']);
    await git(['-C', dir, 'commit', '-m', 'c2']);
    const chain2 = await inspectGit(dir);
    expect(chain2.gitCommit).not.toBe(chain1.gitCommit);

    // Symlinked HEAD must safely bypass the fast file cache and fall back to Git without crashing or returning stale cache.
    const headPath = path.join(dir, '.git', 'HEAD');
    const headCopy = path.join(dir, '.git', 'HEAD_TARGET');
    await writeFile(headCopy, 'ref: refs/heads/main\n');
    await unlink(headPath);
    await symlink(headCopy, headPath);
    const viaSymlink = await inspectGit(dir);
    expect(viaSymlink).toEqual({});
  });

  it('#5 bounds simultaneous leaf reads in saved topology and live catalog discovery to <= 8', async () => {
    const manifest = {
      schemaVersion: 1,
      projectId: 'proj-fanout',
      name: 'Fanout',
      designSystem: 'design-system/system.json',
      components: 'components',
      canvases: Array.from({ length: 4 }, (_, ci) => `canvases/c${ci}/canvas.json`),
      sourceRoots: ['src'],
      assetRoots: [],
    };
    const lock = {
      schemaVersion: 1,
      renderer: { name: 'helpra-web', version: '0.1.0' },
      tokenProfile: 'dtcg-2025.10-core-v1',
      dependencies: {},
    };
    const files = new Map<string, string>();
    files.set('design.manifest.json', JSON.stringify(manifest));
    files.set('design.lock.json', JSON.stringify(lock));
    for (let ci = 0; ci < 4; ci++) {
      const pagePaths = Array.from({ length: 4 }, (_, pi) => `canvases/c${ci}/p${pi}/page.json`);
      files.set(`canvases/c${ci}/canvas.json`, JSON.stringify({ schemaVersion: 1, id: `canvas-${ci}`, name: `C${ci}`, order: ci, pagePaths }));
      for (let pi = 0; pi < 4; pi++) {
        const boardPaths = Array.from({ length: 4 }, (_, bi) => `canvases/c${ci}/p${pi}/b${bi}.json`);
        files.set(`canvases/c${ci}/p${pi}/page.json`, JSON.stringify({ schemaVersion: 1, id: `page-${ci}-${pi}`, canvasId: `canvas-${ci}`, name: `P${pi}`, order: pi, artboardPaths: boardPaths }));
        for (let bi = 0; bi < 4; bi++) {
          files.set(`canvases/c${ci}/p${pi}/b${bi}.json`, JSON.stringify({
            schemaVersion: 1,
            id: `board-${ci}-${pi}-${bi}`,
            pageId: `page-${ci}-${pi}`,
            name: `B${bi}`,
            order: bi,
            viewport: { width: 320, height: 640 },
            position: { x: bi * 400, y: 0 },
            entrypoint: { kind: 'html', path: 'src/landing.html' },
            scenario: { id: 'default' },
            theme: 'light',
          }));
        }
      }
    }

    let inFlight = 0;
    let peak = 0;
    const reader = {
      async readFile(file: string) {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await delay(5);
        inFlight -= 1;
        const content = files.get(file);
        if (!content) throw new Error(`missing ${file}`);
        return { path: file, content, hash: hashBytes(content) };
      },
    };
    const topo = await readSnapshotTopology(reader);
    expect(topo.topology.artboards).toHaveLength(64);
    expect(peak).toBeLessThanOrEqual(8);

    // Live catalogs share one limiter across working copies and do not open the lock.
    files.delete('design.lock.json');
    peak = 0;
    const sharedLimiter = createConcurrencyLimiter(8);
    const [sum1, sum2] = await Promise.all([
      readTopologyDescriptors(reader, { sharedLimiter }),
      readTopologyDescriptors(reader, { sharedLimiter }),
    ]);
    expect(sum1).toEqual(topo);
    expect(sum2).toEqual(topo);
    expect(peak).toBeLessThanOrEqual(8);
  });

  it('#6 preserves depth-first error ordering in both budgeted and unbudgeted readSnapshotTopology', async () => {
    const files = new Map<string, string>([
      ['design.manifest.json', JSON.stringify({
        schemaVersion: 1,
        projectId: 'proj-order',
        name: 'Order',
        designSystem: 'design-system/system.json',
        components: 'components',
        canvases: ['canvases/c0/canvas.json', 'canvases/c1/canvas.json'],
        sourceRoots: ['src'],
        assetRoots: [],
      })],
      ['design.lock.json', JSON.stringify({
        schemaVersion: 1,
        renderer: { name: 'helpra-web', version: '0.1.0' },
        tokenProfile: 'dtcg-2025.10-core-v1',
        dependencies: {},
      })],
      ['canvases/c0/canvas.json', JSON.stringify({ schemaVersion: 1, id: 'c0', name: 'C0', order: 0, pagePaths: ['canvases/c0/p0.json'] })],
      // First canvas's page has wrong parent canvasId -> missing_reference MUST win over c1's invalid JSON.
      ['canvases/c0/p0.json', JSON.stringify({ schemaVersion: 1, id: 'p0', canvasId: 'wrong-canvas', name: 'P0', order: 0, artboardPaths: [] })],
      ['canvases/c1/canvas.json', '{ malformed json'],
    ]);
    const reader = {
      async readFile(file: string) {
        const content = files.get(file);
        if (!content) throw new Error(`missing ${file}`);
        return { path: file, content, hash: hashBytes(content) };
      },
    };
    await expect(readSnapshotTopology(reader)).rejects.toMatchObject({ code: 'missing_reference' });
    await expect(readSnapshotTopology(reader, new SearchBudget())).rejects.toMatchObject({ code: 'missing_reference' });
  });

  it('#8 isolates cached operation JSON schemas from caller mutation', async () => {
    const dir = await makeTempDir('helpra-fix-schema-');
    const workspace = await createWorkspaceService({ stateDir: path.join(dir, 'state'), watch: false });
    try {
      const dispatcher = createOperations({
        workspace,
        design: {} as never,
        renderer: {} as never,
        review: {} as never,
        mode: 'local',
      });
      const first = dispatcher.listOperations({ kind: 'human', trustedLocal: true });
      const ctxOp1 = first.find((op) => op.name === 'design_get_context');
      expect(ctxOp1).toBeDefined();
      const props1 = (ctxOp1?.inputSchema as { properties?: Record<string, unknown> }).properties;
      expect(props1).toBeDefined();
      if (props1) props1.limit = { mutated: true };

      const second = dispatcher.listOperations({ kind: 'human', trustedLocal: true });
      const ctxOp2 = second.find((op) => op.name === 'design_get_context');
      const props2 = (ctxOp2?.inputSchema as { properties?: Record<string, unknown> }).properties;
      expect(props2?.limit).not.toEqual({ mutated: true });
    } finally {
      await workspace.close();
    }
  });

  it('#9 grants immutable Cache-Control only to assets listed in Vite .vite/manifest.json', async () => {
    const uiDir = await makeTempDir('helpra-fix-ui-manifest-');
    await mkdir(path.join(uiDir, 'assets'), { recursive: true });
    await mkdir(path.join(uiDir, '.vite'), { recursive: true });
    await writeFile(path.join(uiDir, 'assets', 'release-20261204.js'), 'console.log(1);');
    await writeFile(path.join(uiDir, 'assets', 'index-AbCd1234.js'), 'console.log(2);');

    const cache = new UiAssetCache();
    try {
      const policy = publicAssetPolicy(uiDir, cache, 'no-cache');
      // Without manifest: even a filename matching the hash pattern must NOT be immutable.
      expect(await policy('assets/release-20261204.js')).toBe('no-cache');
      expect(await policy('assets/index-AbCd1234.js')).toBe('no-cache');

      await writeFile(
        path.join(uiDir, '.vite', 'manifest.json'),
        JSON.stringify({ 'index.html': { file: 'assets/index-AbCd1234.js' } }),
      );
      expect(await policy('assets/index-AbCd1234.js')).toBe('public, max-age=31536000, immutable');
      expect(await policy('assets/release-20261204.js')).toBe('no-cache');
    } finally {
      cache.close();
    }
  });

  it('#10 invalidates in-flight read deduplication upon mutation settlement so post-write reads never join stale responses', async () => {
    let resolveStaleRead!: (res: Response) => void;
    let resolveMutation!: (res: Response) => void;
    let listCalls = 0;

    const mockFetch: typeof fetch = (input) => {
      const url = String(input);
      if (url.endsWith('/design_list_projects')) {
        listCalls += 1;
        if (listCalls === 1) {
          return new Promise<Response>((resolve) => { resolveStaleRead = resolve; });
        }
        return Promise.resolve(Response.json({ ok: true, data: { projects: [{ id: 'after' }] } }));
      }
      if (url.endsWith('/design_update_project')) {
        return new Promise<Response>((resolve) => { resolveMutation = resolve; });
      }
      throw new Error(`unexpected fetch ${url}`);
    };

    vi.stubGlobal('fetch', mockFetch);
    const client = new DesignClient('token', 'http://127.0.0.1:49999');
    const listSchema = z.object({ projects: z.array(z.object({ id: z.string() })) });

    // Start mutation, then start a read while the mutation is still pending.
    const writePromise = client.operation('design_update_project', { workingCopyId: 'wc1' }, z.unknown());
    const inFlightRead = client.operation('design_list_projects', {}, listSchema);

    // Finish the mutation BEFORE the stale read settles.
    resolveMutation(Response.json({ ok: true, data: { ok: true } }));
    await writePromise;

    // A new read started after mutation settlement must issue a fresh request ('after'),
    // NOT join the stale in-flight read ('before').
    const postWriteRead = client.operation('design_list_projects', {}, listSchema);
    resolveStaleRead(Response.json({ ok: true, data: { projects: [{ id: 'before' }] } }));

    expect(await postWriteRead).toEqual({ projects: [{ id: 'after' }] });
    expect(await inFlightRead).toEqual({ projects: [{ id: 'before' }] });
    expect(listCalls).toBe(2);
  });

  it('#15 & #17 resets rejected drawing font loads with cache bypass on retry and classifies module-eval vs fetch errors', async () => {
    const bypassFlags: boolean[] = [];
    setDrawingFontsLoaderForTest(async (bypassCache) => {
      bypassFlags.push(bypassCache);
      if (bypassFlags.length === 1) throw new Error('corrupted font payload');
      return '@font-face{font-family:Inter}';
    });
    await expect(loadDrawingFontsCss()).rejects.toThrow('corrupted font payload');
    await expect(loadDrawingFontsCss()).resolves.toBe('@font-face{font-family:Inter}');
    // Cached after success
    await expect(loadDrawingFontsCss()).resolves.toBe('@font-face{font-family:Inter}');
    expect(bypassFlags).toEqual([false, true]);

    expect(isDynamicImportFetchError(new TypeError('Failed to fetch dynamically imported module: http://127.0.0.1:4310/assets/a.js'))).toBe(true);
    expect(isDynamicImportFetchError(new Error('top-level module eval crash'))).toBe(false);
    expect(localized('Не удалось загрузить модуль интерфейса. Проверьте соединение и попробуйте ещё раз.')).not.toContain('http://');
    expect(localized('Не удалось загрузить модуль интерфейса. Обновите страницу, чтобы восстановить работу.')).not.toContain('Failed to fetch');

    let lazyLoads = 0;
    const lazyMod = createRetryableLazy(async () => {
      lazyLoads += 1;
      return { default: () => null };
    });
    lazyMod.preload();
    expect(lazyLoads).toBe(1);
    lazyMod.reset();
    lazyMod.preload();
    expect(lazyLoads).toBe(2);
  });

  it('Delta #1 detects mid-scan HTML edit between dependency walk and digest read and refuses incoherent caching', async () => {
    const root = await makeTempDir('helpra-delta-inv-');
    await createDemoProject(root);
    await mkdir(path.join(root, 'src', 'extra'), { recursive: true });
    await writeFile(path.join(root, 'src', 'extra', 'old.css'), 'body { color: red; }\n');
    await writeFile(path.join(root, 'src', 'extra', 'new.css'), 'body { color: blue; }\n');
    const landingPath = path.join(root, 'src', 'landing.html');
    await writeFile(landingPath, '<!doctype html><link rel="stylesheet" href="./extra/old.css"><body>old</body>');
    await delay(250);

    const trace = createLiveScanTrace();
    const loaded = await loadProject(root, undefined, undefined, undefined, trace);
    const paths = await sourcePaths(root, loaded.manifest, undefined, [], undefined, { loaded, trace });
    expect(paths).toContain('src/extra/old.css');

    // Mutate landing.html AFTER dependency inventory walk, wait >200ms, then complete digest pass.
    await writeFile(landingPath, '<!doctype html><link rel="stylesheet" href="./extra/new.css"><body>new</body>');
    await delay(250);

    const rev = await scanRevision(root, loaded.manifest, undefined, undefined, undefined, { loaded, trace });
    expect(hasLiveTraceConflict(trace)).toBe(true);
    expect(await buildLiveVerificationFromTrace(root, trace, rev.files)).toBeUndefined();
  });

  it('Delta #2 invalidates both inspectGit and inspectGitRepository when core.bare=true is configured', async () => {
    const dir = await makeTempDir('helpra-delta-git-bare-');
    await git(['-C', dir, 'init', '-b', 'main']);
    await git(['-C', dir, 'config', 'user.email', 'test@example.com']);
    await git(['-C', dir, 'config', 'user.name', 'Test User']);
    await writeFile(path.join(dir, 'a.txt'), 'v1\n');
    await git(['-C', dir, 'add', 'a.txt']);
    await git(['-C', dir, 'commit', '-m', 'c1']);
    await delay(250);

    const warmGit = await inspectGit(dir);
    const warmRepo = await inspectGitRepository(dir);
    expect(warmGit.gitRoot).toBeDefined();
    expect(warmRepo.branch).toBe('main');

    await git(['-C', dir, 'config', 'core.bare', 'true']);
    expect(await inspectGit(dir)).toEqual({});
    expect(await inspectGitRepository(dir)).toEqual({});
  });

  it('Delta #4 invalidates root client in-flight reads when a scoped forProject client commits a write', async () => {
    let resolveStale!: (res: Response) => void;
    let resolveWrite!: (res: Response) => void;
    let listCalls = 0;

    const mockFetch: typeof fetch = (input) => {
      const url = String(input);
      if (url.endsWith('/design_list_recents')) {
        listCalls += 1;
        if (listCalls === 1) return new Promise<Response>((resolve) => { resolveStale = resolve; });
        return Promise.resolve(Response.json({ ok: true, data: { items: [{ id: 'after' }] } }));
      }
      if (url.endsWith('/design_touch_recent')) {
        return new Promise<Response>((resolve) => { resolveWrite = resolve; });
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    vi.stubGlobal('fetch', mockFetch);
    const scope = new ExternalRequestScope('csrf-token', () => undefined);
    const unbind = bindExternalRequests(scope);
    try {
      const rootClient = new DesignClient('', 'http://127.0.0.1:49998', 'csrf-token');
      const scopedClient = rootClient.forProject?.({
        projectKey: 'proj-1',
        workingCopyId: 'wc1',
        aclVersion: 1,
        role: 'Editor',
        permissions: ['canvas.edit'],
        operations: ['design_touch_recent', 'design_list_recents'],
      });
      if (!scopedClient) throw new Error('expected scoped client');

      const schema = z.object({ items: z.array(z.object({ id: z.string() })) });
      const writeP = scopedClient.operation('design_touch_recent', { kind: 'canvas', workingCopyId: 'wc1', canvasId: 'c1' }, z.unknown());
      const inFlightRootRead = rootClient.operation('design_list_recents', {}, schema);
      await delay(5);

      resolveWrite(Response.json({ ok: true, data: { ok: true } }));
      await writeP;

      const postWriteRootRead = rootClient.operation('design_list_recents', {}, schema);
      resolveStale(Response.json({ ok: true, data: { items: [{ id: 'before' }] } }));

      expect(await postWriteRootRead).toEqual({ items: [{ id: 'after' }] });
      expect(await inFlightRootRead).toEqual({ items: [{ id: 'before' }] });
      expect(listCalls).toBe(2);
    } finally {
      unbind();
      scope.stop();
    }
  });

  it('Delta #5 & #6 shares topology limiter across concurrent workflow summaries and canonicalizes relative uiDir for manifest policy', async () => {
    const manifest = {
      schemaVersion: 1,
      projectId: 'proj-wf',
      name: 'WF',
      designSystem: 'design-system/system.json',
      components: 'components',
      canvases: ['canvases/c0/canvas.json', 'canvases/c1/canvas.json'],
      sourceRoots: ['src'],
      assetRoots: [],
    };
    const lock = {
      schemaVersion: 1,
      renderer: { name: 'helpra-web', version: '0.1.0' },
      tokenProfile: 'dtcg-2025.10-core-v1',
      dependencies: {},
    };
    const files = new Map<string, string>([
      ['design.manifest.json', JSON.stringify(manifest)],
      ['design.lock.json', JSON.stringify(lock)],
    ]);
    for (let ci = 0; ci < 2; ci++) {
      const pagePaths = Array.from({ length: 2 }, (_, pi) => `canvases/c${ci}/p${pi}/page.json`);
      files.set(`canvases/c${ci}/canvas.json`, JSON.stringify({ schemaVersion: 1, id: `c-${ci}`, name: `C${ci}`, order: ci, pagePaths }));
      for (let pi = 0; pi < 2; pi++) {
        const boardPaths = Array.from({ length: 4 }, (_, bi) => `canvases/c${ci}/p${pi}/b${bi}.json`);
        files.set(`canvases/c${ci}/p${pi}/page.json`, JSON.stringify({ schemaVersion: 1, id: `p-${ci}-${pi}`, canvasId: `c-${ci}`, name: `P${pi}`, order: pi, artboardPaths: boardPaths }));
        for (let bi = 0; bi < 4; bi++) {
          files.set(`canvases/c${ci}/p${pi}/b${bi}.json`, JSON.stringify({
            schemaVersion: 1,
            id: `b-${ci}-${pi}-${bi}`,
            pageId: `p-${ci}-${pi}`,
            name: `B${bi}`,
            order: bi,
            viewport: { width: 320, height: 640 },
            position: { x: bi * 400, y: 0 },
            entrypoint: { kind: 'html', path: 'src/landing.html' },
            scenario: { id: 'default' },
            theme: 'light',
          }));
        }
      }
    }

    let inFlight = 0;
    let peak = 0;
    const reader = {
      async readFile(file: string) {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await delay(5);
        inFlight -= 1;
        const content = files.get(file) ?? '';
        return { path: file, content, hash: hashBytes(content) };
      },
    };
    const shared = createConcurrencyLimiter(8);
    await Promise.all([
      readSnapshotTopology(reader, undefined, shared),
      readSnapshotTopology(reader, undefined, shared),
    ]);
    expect(peak).toBeLessThanOrEqual(8);

    // Delta #6: relative uiDir must still resolve .vite/manifest.json and return immutable.
    const uiDir = await makeTempDir('helpra-delta-rel-ui-');
    await mkdir(path.join(uiDir, '.vite'), { recursive: true });
    await writeFile(
      path.join(uiDir, '.vite', 'manifest.json'),
      JSON.stringify({ 'index.html': { file: 'assets/index-AbCd1234.js' } }),
    );
    const relativeUiDir = path.relative(process.cwd(), uiDir);
    const cache = new UiAssetCache();
    try {
      const policy = publicAssetPolicy(relativeUiDir, cache, 'no-cache');
      expect(await policy('assets/index-AbCd1234.js')).toBe('public, max-age=31536000, immutable');
      expect(await policy('assets/release-20261204.js')).toBe('no-cache');
    } finally {
      cache.close();
    }
  });

  it('Round 3 #1A marks LiveScanTrace conflicted when readProjectFile sees an unstable FD read during discovery', async () => {
    const dir = await makeTempDir('helpra-r3-unstable-fd-');
    await createDemoProject(dir);
    const root = await realpath(dir);
    const targetRel = 'design.manifest.json';
    const targetAbs = path.join(root, targetRel);
    await delay(260);

    const trace = createLiveScanTrace();
    const nowNs = BigInt(Date.now()) * 1_000_000n;
    let checkCalls = 0;
    const budget = {
      check() {
        checkCalls += 1;
        // Bump mtime in-place (keeping byte size identical) right before handle.stat() after-check.
        if (checkCalls === 3) {
          const past = new Date(Date.now() - 5000);
          utimesSync(targetAbs, past, past);
        }
      },
      nodes() {},
      entries() {},
      file() {},
      admitFile() {},
      parseJson<T>(_source: string, fn: (v: unknown) => T) { return fn(null); },
      parseSource(_source: string, fn: () => void) { fn(); },
      runSync<T>(fn: () => T) { return fn(); },
    } as unknown as Parameters<typeof readProjectFile>[2]['budget'];

    await readProjectFile(root, targetRel, {
      budget,
      onStat: (filename, stat) => recordLiveTraceFile(trace, 'derived', nowNs, filename, stat),
    }, bytes => bytes.toString('utf8'));

    expect(checkCalls).toBeGreaterThanOrEqual(3);
    expect(hasLiveTraceConflict(trace)).toBe(true);
    const loaded = await loadProject(root);
    const rev = await scanRevision(root, loaded.manifest, undefined, undefined, undefined, { loaded, trace });
    expect(await buildLiveVerificationFromTrace(root, trace, rev.files)).toBeUndefined();
  });

  it('Round 3 #1B records higher-priority missing import candidates outside declared roots and invalidates cache on creation', async () => {
    const dir = await makeTempDir('helpra-r3-higher-priority-');
    const stateDir = await makeTempDir('helpra-r3-higher-priority-state-');
    await createDemoProject(dir);
    const root = await realpath(dir);

    // Create extra/theme.tsx OUTSIDE declared sourceRoots and import ../extra/theme from a tracked HTML artboard.
    await mkdir(path.join(root, 'extra'), { recursive: true });
    await writeFile(path.join(root, 'extra', 'theme.tsx'), 'export const accent = "tsx";\n');
    const loadedInit = await loadProject(root);
    const entryRel = loadedInit.topology.artboards[0]!.value.entrypoint.path;
    const entryAbs = path.join(root, entryRel);
    const relImport = path.posix.relative(path.posix.dirname(entryRel), 'extra/theme');
    await writeFile(
      entryAbs,
      `<!doctype html><html><body><script type="module">import "${relImport.startsWith('.') ? relImport : './' + relImport}";</script></body></html>\n`,
    );
    await delay(260);

    // Case 1: higher-priority extra/theme.ts appears between discovery and cache publication.
    const trace = createLiveScanTrace();
    const loaded = await loadProject(root, undefined, undefined, undefined, trace);
    const paths = await sourcePaths(root, loaded.manifest, undefined, undefined, undefined, { loaded, trace });
    expect(paths).toContain('extra/theme.tsx');
    expect(trace.visitedMissing.has(path.join(root, 'extra', 'theme.ts'))).toBe(true);

    const revBefore = await scanRevision(root, loaded.manifest, undefined, undefined, undefined, { loaded, trace });
    await writeFile(path.join(root, 'extra', 'theme.ts'), 'export const accent = "ts";\n');
    expect(await buildLiveVerificationFromTrace(root, trace, revBefore.files)).toBeUndefined();

    // Case 2: cached workspace.revision() invalidates immediately when extra/theme.ts appears later.
    await unlink(path.join(root, 'extra', 'theme.ts'));
    await delay(260);
    const workspace = await createWorkspaceService({ stateDir });
    const opened = await workspace.openProject({ rootPath: root });
    const first = await workspace.revision(opened.workingCopyId);
    expect(first.files.some(f => f.path === 'extra/theme.tsx')).toBe(true);
    expect(first.files.some(f => f.path === 'extra/theme.ts')).toBe(false);

    // Warm cache hit before creating higher-priority candidate.
    const warm = await workspace.revision(opened.workingCopyId);
    expect(warm.contentRevision).toBe(first.contentRevision);

    // Now create extra/theme.ts outside declared roots; cache MUST miss and switch to extra/theme.ts.
    await writeFile(path.join(root, 'extra', 'theme.ts'), 'export const accent = "ts-override";\n');
    await delay(260);
    const after = await workspace.revision(opened.workingCopyId);
    expect(after.contentRevision).not.toBe(first.contentRevision);
    expect(after.files.some(f => f.path === 'extra/theme.ts')).toBe(true);
    expect(after.files.some(f => f.path === 'extra/theme.tsx')).toBe(false);
  });

  it('Round 3 #2 rejects corrupted-body WOFF2 with intact 48-byte header via FontFace.load and recovers with no-store', async () => {
    setDrawingFontsLoaderForTest(undefined);
    // Construct a 64-byte buffer with valid 'wOF2' magic + intact 48-byte header and zeroed body.
    const corruptWoff2 = new Uint8Array(64);
    corruptWoff2[0] = 0x77; // 'w'
    corruptWoff2[1] = 0x4f; // 'O'
    corruptWoff2[2] = 0x46; // 'F'
    corruptWoff2[3] = 0x32; // '2'
    const validWoff2 = new Uint8Array(64);
    validWoff2.set(corruptWoff2);
    validWoff2[48] = 0xde;
    validWoff2[49] = 0xad;

    let attempt = 0;
    const cacheModes: Array<RequestCache | undefined> = [];
    vi.stubGlobal('fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
      cacheModes.push(init?.cache);
      const body = attempt === 0 ? corruptWoff2 : validWoff2;
      return new Response(body, { status: 200, headers: { 'content-type': 'font/woff2' } });
    });

    let fontFaceLoads = 0;
    class MockFontFace {
      private readonly bytes: Uint8Array;
      constructor(_family: string, source: ArrayBuffer | ArrayBufferView) {
        this.bytes = source instanceof ArrayBuffer ? new Uint8Array(source) : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
      }
      async load() {
        fontFaceLoads += 1;
        if (this.bytes[48] === 0 && this.bytes[49] === 0) {
          throw new DOMException('Failed to decode WOFF2 payload', 'NetworkError');
        }
        return this;
      }
    }
    vi.stubGlobal('FontFace', MockFontFace);

    try {
      await expect(loadDrawingFontsCss()).rejects.toThrow(/Failed to decode WOFF2 payload/);
      expect(cacheModes.every(mode => mode === 'default')).toBe(true);

      attempt = 1;
      cacheModes.length = 0;
      const css = await loadDrawingFontsCss();
      expect(css).toContain('data:font/woff2;base64,');
      expect(cacheModes.every(mode => mode === 'no-store')).toBe(true);
      expect(fontFaceLoads).toBeGreaterThanOrEqual(3);
    } finally {
      vi.unstubAllGlobals();
      setDrawingFontsLoaderForTest(undefined);
    }
  });
});
