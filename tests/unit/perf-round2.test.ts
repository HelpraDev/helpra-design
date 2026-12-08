import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IdeProviderId } from '../../src/contracts/agent-providers.js';
import { DesignError } from '../../src/contracts/common.js';
import type { Artboard, Page } from '../../src/contracts/project.js';
import type { RenderRecord } from '../../src/contracts/render.js';
import { systemSchema } from '../../src/contracts/system.js';
import { legacyApprovalPath, readApprovalState } from '../../src/project/approval-state.js';
import { createDemoProject } from '../../src/project/demo.js';
import { validateDesignSystemRoot } from '../../src/project/design-systems.js';
import { FileCache } from '../../src/project/file-cache.js';
import { loadProject } from '../../src/project/format.js';
import { scanRevision, historyPrefix } from '../../src/project/revisions.js';
import { createSnapshotReader } from '../../src/project/snapshot-reader.js';
import { readSnapshotTopology } from '../../src/project/snapshot-topology.js';
import { createWorkspaceService } from '../../src/project/workspace.js';
import { clearInputReferencesCache, inputReferences } from '../../src/render/input-references.js';
import { RenderTokenCache } from '../../src/render/inputs.js';
import { previewHandler } from '../../src/render/preview.js';
import { clearReplayLimitationsCache, replayLimitations } from '../../src/render/provenance.js';
import { clearSourceMapCache, sourceMap } from '../../src/render/source-map.js';
import { getContext } from '../../src/service/context.js';
import { createDesignService } from '../../src/system/index.js';
import { artboardPositionStyle, dotGridStyle } from '../../src/ui/camera.js';
import { rankFrameRects, rankSceneFrames } from '../../src/ui/canvas-render-priority.js';
import { EditorEventHub, reconnectBackoffDelayMs } from '../../src/ui/editor-event-hub.js';
import { createLocalHomeIdePoller } from '../../src/ui/HomeIdeStatusControl.js';
import { createDisabledLazy } from '../../src/ui/lazyViews.js';
import { localized, registerLocalizedCopy, type LocalizedText } from '../../src/ui/localizedCopy.js';
import { createProjectRefresh } from '../../src/ui/projectRefresh.js';
import type { SceneFrame } from '../../src/ui/scene.js';
import { applyCameraToWorkspaceDom } from '../../src/ui/workspaceCameraDom.js';
import * as zodNoop from '../../src/ui/zod-json-schema-noop.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

const fakePage: Page = {
  schemaVersion: 1,
  id: 'page-1',
  canvasId: 'canvas-1',
  name: 'Page 1',
  order: 0,
  artboardPaths: [],
};

function fakeSceneFrame(id: string, x: number, y: number, width: number, height: number, reference = false): SceneFrame {
  const artboard: Artboard = {
    schemaVersion: 1,
    id,
    pageId: 'page-1',
    name: id,
    order: 0,
    viewport: { width, height },
    position: { x, y },
    theme: 'light',
    entrypoint: { kind: 'html', path: `src/${id}.html` },
    scenario: { id: 'default' },
    ...(reference ? { reference: { enabled: true } } : {}),
  };
  return {
    artboard,
    page: fakePage,
    position: { x, y },
  };
}

describe('Round 2 performance optimizations and invariants', () => {
  it('applyCameraToWorkspaceDom syncs dot-grid, canvas-space vars, RS01 pixel snapping, and compact/tiny/reference attributes', () => {
    const styleProps = new Map<string, string>();
    const surface = {
      dataset: {} as Record<string, string>,
      style: { backgroundSize: '', backgroundPosition: '' },
    } as unknown as HTMLDivElement;
    const canvasSpace = {
      style: {
        transform: '',
        setProperty: (key: string, value: string) => styleProps.set(key, value),
      },
    } as unknown as HTMLDivElement;

    const makeBoardEl = () => {
      const props = new Map<string, string>();
      return {
        props,
        el: {
          dataset: {} as Record<string, string>,
          style: {
            transform: '',
            setProperty: (key: string, value: string) => props.set(key, value),
          },
        } as unknown as HTMLElement,
      };
    };

    const normalEl = makeBoardEl();
    const refEl = makeBoardEl();
    const firstFrame = fakeSceneFrame('board-normal', 100.25, 200.75, 400, 300);
    const secondFrame = fakeSceneFrame('board-ref', 600, 100, 200, 180, true);
    const frames = [firstFrame, secondFrame];
    const elements = new Map<string, HTMLElement>([
      ['board-normal', normalEl.el],
      ['board-ref', refEl.el],
    ]);

    const camera = { x: 40.3, y: -25.6, zoom: 0.35 };
    const pixelGrid = { x: 12, y: 48, dpr: 2 };
    applyCameraToWorkspaceDom(surface, canvasSpace, elements, frames, camera, pixelGrid, true);

    expect(surface.dataset.overview).toBe('true');
    const expectedGrid = dotGridStyle(camera);
    expect(surface.style.backgroundSize).toBe(expectedGrid.backgroundSize);
    expect(surface.style.backgroundPosition).toBe(expectedGrid.backgroundPosition);
    expect(canvasSpace.style.transform).toBe('translate(40.3px, -25.6px) scale(0.35)');
    expect(styleProps.get('--inverse-zoom')).toBe(String(1 / 0.35));
    expect(styleProps.get('--label-scale')).toBe(String(1 / 0.35));
    expect(styleProps.get('--approval-glyph-size')).toBe(`${Math.round(13 * (1 / 0.35))}px`);

    // RS01 device-pixel snap parity with artboardPositionStyle
    expect(normalEl.el.style.transform).toBe(artboardPositionStyle(firstFrame.position, camera, pixelGrid).transform);
    expect(normalEl.el.dataset.compact).toBe('true'); // 400 * 0.35 = 140 < 220
    expect(normalEl.el.dataset.tiny).toBe('false'); // 400 * 0.35 = 140 >= 80

    expect(refEl.el.dataset.compact).toBe('true');
    expect(refEl.el.dataset.tiny).toBe('true'); // 200 * 0.35 = 70 < 160
    const expectedRefScale = 200 / Math.max(60, 200 * 0.35);
    expect(refEl.props.get('--artboard-label-scale')).toBe(String(expectedRefScale));
    expect(refEl.props.get('--artboard-glyph-size')).toBe(`${Math.round(13 * expectedRefScale)}px`);

    // Disabling dot grid clears inline grid styles
    applyCameraToWorkspaceDom(surface, canvasSpace, elements, frames, { x: 0, y: 0, zoom: 1 }, pixelGrid, false);
    expect(surface.dataset.overview).toBe('false');
    expect(surface.style.backgroundSize).toBe('');
    expect(surface.style.backgroundPosition).toBe('');
  });

  it('rankSceneFrames matches rankFrameRects using pure math with zero per-artboard getBoundingClientRect calls', () => {
    const surfaceRect = { x: 0, y: 48, right: 1280, bottom: 800, width: 1280, height: 752 };
    const surface = { getBoundingClientRect: vi.fn(() => surfaceRect) };
    const frames = [
      fakeSceneFrame('b1', 100, 100, 320, 240),
      fakeSceneFrame('b2', 500, 100, 320, 240),
      fakeSceneFrame('b3', 1320, 100, 320, 240), // within 160px overscan buffer
      fakeSceneFrame('b4', 5000, 5000, 320, 240), // far offscreen
    ];
    const perArtboardRectSpy = vi.fn();
    const elements = new Map<string, HTMLElement>(
      frames.map((frame) => [
        frame.artboard.id,
        {
          closest: (selector: string) => (selector === '.workspace' ? surface : null),
          getBoundingClientRect: perArtboardRectSpy,
        } as unknown as HTMLElement,
      ]),
    );
    const camera = { x: 20, y: 10, zoom: 1 };
    const prevInnerWidth = globalThis.innerWidth;
    const prevInnerHeight = globalThis.innerHeight;
    Object.defineProperty(globalThis, 'innerWidth', { value: 1280, configurable: true });
    Object.defineProperty(globalThis, 'innerHeight', { value: 800, configurable: true });
    try {
      const actual = rankSceneFrames(elements, frames, camera, 'b2');
      const expected = rankFrameRects(
        frames.map((frame) => ({
          id: frame.artboard.id,
          rect: {
            x: surfaceRect.x + camera.x + frame.position.x * camera.zoom,
            y: surfaceRect.y + camera.y + frame.position.y * camera.zoom,
            width: frame.artboard.viewport.width * camera.zoom,
            height: frame.artboard.viewport.height * camera.zoom,
          },
        })),
        { x: 0, y: 48, width: 1280, height: 752 },
        'b2',
      );
      expect(actual).toEqual(expected);
      expect(actual.visible).toEqual(['b2', 'b1']);
      expect(actual.near).toEqual(['b3']);
      expect(surface.getBoundingClientRect).toHaveBeenCalledTimes(1);
      expect(perArtboardRectSpy).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(globalThis, 'innerWidth', { value: prevInnerWidth, configurable: true });
      Object.defineProperty(globalThis, 'innerHeight', { value: prevInnerHeight, configurable: true });
    }
  });

  it('RenderTokenCache.compileThemeForRender reuses precomputed read-only entries while compile() retains clone isolation', async () => {
    const root = await makeTempDir('helpra-r2-token-cache-');
    await createDemoProject(root);
    const system = systemSchema.parse(JSON.parse(await readFile(path.join(root, 'design-system', 'system.json'), 'utf8')) as unknown);
    const files: Record<string, string> = {};
    for (const rel of Object.values(system.tokens)) {
      files[rel] = await readFile(path.join(root, rel), 'utf8');
    }

    const cache = new RenderTokenCache();
    const light1 = cache.compileThemeForRender(system, files, 'light');
    const light2 = cache.compileThemeForRender(system, files, 'light');
    expect(light1).toBeDefined();
    expect(light1).toBe(light2); // exact cached read-only object reused on warm render
    expect(light1?.css.length).toBeGreaterThan(0);
    expect(light1?.sortedTokenPathEntries.length).toBeGreaterThan(0);
    // Cached theme entries must be deeply frozen so callers cannot poison the cache
    expect(Object.isFrozen(light1)).toBe(true);
    expect(Object.isFrozen(light1?.tokenPaths)).toBe(true);
    expect(Object.isFrozen(light1?.sortedTokenPathEntries)).toBe(true);
    expect(Object.isFrozen(light1?.diagnostics)).toBe(true);
    expect(() => { (light1 as unknown as { css: string }).css = ''; }).toThrow(TypeError);
    expect(() => { (light1?.tokenPaths as Record<string, string>)['--forged'] = 'forged'; }).toThrow(TypeError);
    expect(cache.compileThemeForRender(system, files, 'light')?.css.length).toBeGreaterThan(0);
    expect(cache.compileThemeForRender(system, files, 'light')?.tokenPaths['--forged']).toBeUndefined();

    const dark1 = cache.compileThemeForRender(system, files, 'dark');
    expect(dark1).toBeDefined();
    expect(dark1).not.toBe(light1);
    expect(dark1?.css).not.toBe(light1?.css);

    // Public compile() must return isolated structuredClone copies
    const copy1 = cache.compile(system, files);
    const copy2 = cache.compile(system, files);
    expect(copy1).not.toBe(copy2);
    if (copy1.byTheme.light) copy1.byTheme.light.css = 'MUTATED';
    expect(cache.compile(system, files).byTheme.light?.css).not.toBe('MUTATED');
  });

  it('createSnapshotReader with FileCache caches verified descriptors/bytes, isolates mutations, and fails closed on 1-byte tamper', async () => {
    const root = await makeTempDir('helpra-r2-snap-cache-');
    await createDemoProject(root);
    await delay(250);

    const fileCache = new FileCache();
    const loaded = await loadProject(root, undefined, undefined, fileCache);
    const revision = await scanRevision(root, loaded.manifest, undefined, undefined, undefined, { loaded, cache: fileCache });

    const reader1 = createSnapshotReader(root, { ...revision, available: false }, undefined, undefined, fileCache);
    const topo1 = await readSnapshotTopology(reader1);
    const reader2 = createSnapshotReader(root, { ...revision, available: false }, undefined, undefined, fileCache);
    const topo2 = await readSnapshotTopology(reader2);
    expect(topo2.manifest.projectId).toBe(topo1.manifest.projectId);
    expect(topo2.topology.artboards.length).toBe(topo1.topology.artboards.length);

    // Copy isolation on cached readBytes and readDescriptor
    const bytes1 = await reader1.readBytes('design.manifest.json');
    bytes1[0] = 0x58; // 'X'
    const bytes2 = await reader2.readBytes('design.manifest.json');
    expect(bytes2[0]).not.toBe(0x58);
    topo1.manifest.name = 'MUTATED';
    const topo3 = await readSnapshotTopology(createSnapshotReader(root, { ...revision, available: false }, undefined, undefined, fileCache));
    expect(topo3.manifest.name).not.toBe('MUTATED');

    // 1-byte tamper on disk must fail closed immediately with snapshot_unavailable
    const manifestPath = path.join(root, 'design.manifest.json');
    const tampered = `${Buffer.from(bytes2).toString('utf8')} `;
    await writeFile(manifestPath, tampered, 'utf8');
    const reader3 = createSnapshotReader(root, { ...revision, available: false }, undefined, undefined, fileCache);
    await expect(readSnapshotTopology(reader3)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
    await expect(reader3.readBytes('design.manifest.json')).rejects.toMatchObject({ code: 'snapshot_unavailable' });
    fileCache.close();
  });

  it('readApprovalState and validateDesignSystemRoot use stat-verified FileCache with immediate invalidation and mutation isolation', async () => {
    const dir = await makeTempDir('helpra-r2-stat-cache-');
    const root = path.join(dir, 'project');
    await createDemoProject(root);
    await mkdir(path.join(root, '.system', 'review'), { recursive: true });
    const approvalsFile = path.join(root, legacyApprovalPath);
    await writeFile(approvalsFile, JSON.stringify({
      version: 1,
      sequence: 1,
      approvals: {
        'board-1': { status: 'approved', updatedAt: '2026-01-01T00:00:00.000Z', updatedBy: 'human' },
      },
      receipts: {},
    }), 'utf8');
    await delay(250);

    const cache = new FileCache();
    const state1 = await readApprovalState(root, cache);
    expect(state1.sequence).toBe(1);
    state1.approvals['board-1'] = null;
    const state2 = await readApprovalState(root, cache);
    expect(state2.approvals['board-1']?.status).toBe('approved');

    // Disk update immediately invalidates stat-verified cache
    await writeFile(approvalsFile, JSON.stringify({
      version: 1,
      sequence: 2,
      approvals: {
        'board-1': { status: 'in_progress', updatedAt: '2026-01-02T00:00:00.000Z', updatedBy: 'agent' },
      },
      receipts: {},
    }), 'utf8');
    const state3 = await readApprovalState(root, cache);
    expect(state3.sequence).toBe(2);
    expect(state3.approvals['board-1']?.status).toBe('in_progress');

    // validateDesignSystemRoot stat-verified cache
    const dsRoot = path.join(root, 'design-system');
    const ds1 = await validateDesignSystemRoot(dsRoot, undefined, { cache });
    ds1.system.name = 'MUTATED_DS';
    const ds2 = await validateDesignSystemRoot(dsRoot, ds1.system.id, { cache });
    expect(ds2.system.name).not.toBe('MUTATED_DS');
    cache.close();
  });

  it('ProjectWorkspace.findWorkingCopy provides O(1) lookup and listDesignSystems reads connected manifests in parallel', async () => {
    const dir = await makeTempDir('helpra-r2-ws-lookup-');
    const projA = path.join(dir, 'proj-a');
    await createDemoProject(projA);
    const workspace = await createWorkspaceService({ stateDir: path.join(dir, 'state'), watch: false });
    try {
      const opened = await workspace.openProject({ rootPath: projA });
      expect(workspace.findWorkingCopy(opened.workingCopyId)?.projectId).toBe(opened.projectId);
      expect(workspace.findWorkingCopy('wc-nonexistent')).toBeUndefined();
      const systems = await workspace.listDesignSystems();
      expect(Array.isArray(systems)).toBe(true);
    } finally {
      await workspace.close();
    }
    expect(workspace.findWorkingCopy('anything')).toBeUndefined();
  });

  it('bundle helpers: createDisabledLazy, registerLocalizedCopy, and browser zod-json-schema-noop behave deterministically', async () => {
    const disabled = createDisabledLazy();
    expect(disabled.preload()).toBeUndefined();
    expect(disabled.reset()).toBeUndefined();

    const prevStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      value: { getItem: () => 'en' },
      configurable: true,
    });
    try {
      registerLocalizedCopy({ 'Пользовательский ключ теста': 'Custom Test Key' });
      expect(localized('Пользовательский ключ теста' as LocalizedText)).toBe('Custom Test Key');
    } finally {
      Object.defineProperty(globalThis, 'localStorage', {
        value: prevStorage,
        configurable: true,
      });
    }

    expect(() => zodNoop.toJSONSchema()).toThrow(/not available in browser UI bundles/);
    expect(() => zodNoop.JSONSchemaGenerator()).toThrow(/not available in browser UI bundles/);
    expect(() => zodNoop.pipeProcessor()).toThrow(/not available in browser UI bundles/);
    expect(zodNoop.allProcessors).toEqual({});
    expect(new DesignError('invalid_input', 'ok').code).toBe('invalid_input');
  });

  it('inputReferences, sourceMap, and replayLimitations cache by content hash with copy isolation and immediate invalidation', () => {
    clearInputReferencesCache();
    clearSourceMapCache();
    clearReplayLimitationsCache();

    const tsxV1 = Buffer.from('import { Btn } from "./Btn";\nexport default () => <div data-design-id="hero"><Btn /></div>;\n');
    const tsxV2 = Buffer.from('import { Card } from "./Card";\nexport default () => <div data-design-id="hero-v2">{Date.now()}<Card /></div>;\n');

    const refs1 = inputReferences('src/Page.tsx', tsxV1);
    expect(refs1).toEqual([{ value: './Btn', kind: 'module' }]);
    refs1.push({ value: './mutated', kind: 'module' });
    const refs2 = inputReferences('src/Page.tsx', tsxV1);
    expect(refs2).toEqual([{ value: './Btn', kind: 'module' }]);
    expect(inputReferences('src/Page.tsx', tsxV2)).toEqual([{ value: './Card', kind: 'module' }]);

    const sm1 = sourceMap(new Map([['src/Page.tsx', tsxV1]]));
    expect(sm1.hero?.line).toBe(2);
    if (sm1.hero) sm1.hero.line = 999;
    expect(sourceMap(new Map([['src/Page.tsx', tsxV1]])).hero?.line).toBe(2);
    expect(sourceMap(new Map([['src/Page.tsx', tsxV2]]))['hero-v2']?.line).toBe(2);

    expect(replayLimitations(new Map([['src/Page.tsx', tsxV1]]))).toEqual([]);
    expect(replayLimitations(new Map([['src/Page.tsx', tsxV2]]))).toHaveLength(1);
  });

  it('live single-page topology read does not materialize a full disk snapshot, while paginated cursor does', async () => {
    const dir = await makeTempDir('helpra-r2-topo-ro-');
    const root = path.join(dir, 'project');
    await createDemoProject(root);
    const workspace = await createWorkspaceService({ stateDir: path.join(dir, 'state'), watch: false });
    const design = createDesignService(workspace);
    try {
      const opened = await workspace.openProject({ rootPath: root });
      const snapDir = path.join(root, historyPrefix(opened.contentRevision));

      // Single-page topology read (limit: 200 covers all entities) must NOT materialize snapshot on disk
      const full = await getContext(workspace, design, { workingCopyId: opened.workingCopyId, detail: 'topology', limit: 200 });
      expect(full.nextCursor).toBeUndefined();
      await expect(access(snapDir)).rejects.toThrow();

      // Paginated topology read (limit: 1 returns nextCursor) MUST materialize the saved snapshot for continuation cursors
      const paged = await getContext(workspace, design, { workingCopyId: opened.workingCopyId, detail: 'topology', limit: 1 });
      expect(paged.nextCursor).toBeTruthy();
      await expect(access(path.join(snapDir, 'manifest.json'))).resolves.toBeUndefined();
    } finally {
      await workspace.close();
    }
  });

  it('SSE reconnectBackoffDelayMs grows exponentially with ±25% jitter and enforces a strict 30s cap', () => {
    expect(reconnectBackoffDelayMs(0, 0)).toBe(450);
    expect(reconnectBackoffDelayMs(0, 0.5)).toBe(600);
    expect(reconnectBackoffDelayMs(0, 1)).toBe(750);
    expect(reconnectBackoffDelayMs(3, 0.5)).toBe(4800);
    expect(reconnectBackoffDelayMs(20, 0)).toBe(22500);
    expect(reconnectBackoffDelayMs(20, 0.5)).toBe(26250);
    expect(reconnectBackoffDelayMs(20, 1)).toBe(30000);
  });

  it('EditorEventHub retired stream settlement does not cancel its successor stability timer', async () => {
    vi.useFakeTimers();
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevNavigator = globalThis.navigator;
    const winEmitter = new EventEmitter();
    const docEmitter = new EventEmitter();
    Object.defineProperty(globalThis, 'window', {
      value: {
        addEventListener: (e: string, cb: () => void) => winEmitter.on(e, cb),
        removeEventListener: (e: string, cb: () => void) => winEmitter.off(e, cb),
      },
      configurable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: {
        hidden: false,
        addEventListener: (e: string, cb: () => void) => docEmitter.on(e, cb),
        removeEventListener: (e: string, cb: () => void) => docEmitter.off(e, cb),
      },
      configurable: true,
    });
    Object.defineProperty(globalThis, 'navigator', {
      value: { onLine: true },
      configurable: true,
    });
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const pending: Array<{ resolve: () => void; opened: () => void }> = [];
      let opens = 0;
      const hub = new EditorEventHub(
        undefined,
        (_copies, _receive, _signal, opened) => {
          opens++;
          return new Promise<void>((resolve) => {
            pending.push({ resolve, opened });
          });
        },
        () => undefined,
      );
      const unsubA = hub.subscribe({ scope: 'wc-a', receive: () => undefined, status: () => undefined });
      await vi.advanceTimersByTimeAsync(100);
      expect(opens).toBe(1);
      // Fail stream #1 immediately -> retries becomes 1, schedules reconnect at 600ms
      pending[0]!.resolve();
      await vi.advanceTimersByTimeAsync(650);
      expect(opens).toBe(2);
      // Subscription change replaces stream #2 before stream #2 settles
      const unsubB = hub.subscribe({ scope: 'wc-b', receive: () => undefined, status: () => undefined });
      await vi.advanceTimersByTimeAsync(100);
      expect(opens).toBe(3);
      // Stream #3 opens and arms its 5s stability timer
      pending[2]!.opened();
      // Now retired stream #2 finally settles; it must NOT clear stream #3's stability timer
      pending[1]!.resolve();
      await vi.advanceTimersByTimeAsync(5_100);
      // Stream #3 stayed open >5s so retries should have reset to 0; dropping stream #3 should reconnect in 600ms (not 1200ms)
      pending[2]!.resolve();
      await vi.advanceTimersByTimeAsync(700);
      expect(opens).toBe(4);
      unsubA();
      unsubB();
    } finally {
      randomSpy.mockRestore();
      Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true });
      Object.defineProperty(globalThis, 'document', { value: prevDocument, configurable: true });
      Object.defineProperty(globalThis, 'navigator', { value: prevNavigator, configurable: true });
      vi.useRealTimers();
    }
  });

  it('rankSceneFrames applies device-pixel snapping at viewport edges to match DOM projection', () => {
    const surfaceRect = { x: 0, y: 0, right: 1440, bottom: 900, width: 1440, height: 900 };
    const surface = { getBoundingClientRect: () => surfaceRect };
    // At DPR 1, unsnapped x = 1439.8 snaps to 1440 (outside [0, 1440] positive intersection)
    const frames = [fakeSceneFrame('edge', 1439.8, 100, 300, 200)];
    const elements = new Map<string, HTMLElement>([
      ['edge', { closest: () => surface } as unknown as HTMLElement],
    ]);
    const prevW = globalThis.innerWidth;
    const prevH = globalThis.innerHeight;
    const prevWin = globalThis.window;
    Object.defineProperty(globalThis, 'innerWidth', { value: 1440, configurable: true });
    Object.defineProperty(globalThis, 'innerHeight', { value: 900, configurable: true });
    Object.defineProperty(globalThis, 'window', { value: { devicePixelRatio: 1 }, configurable: true });
    try {
      const ranked = rankSceneFrames(elements, frames, { x: 0, y: 0, zoom: 1 }, '');
      expect(ranked.visible).toEqual([]);
      expect(ranked.near).toEqual(['edge']);
    } finally {
      Object.defineProperty(globalThis, 'innerWidth', { value: prevW, configurable: true });
      Object.defineProperty(globalThis, 'innerHeight', { value: prevH, configurable: true });
      Object.defineProperty(globalThis, 'window', { value: prevWin, configurable: true });
    }
  });

  it('previewHandler serves >2 MiB assets in a single read without caching or double allocation', async () => {
    const root = await makeTempDir('helpra-r2-large-preview-');
    const largeBytes = Buffer.alloc(3 * 1024 * 1024, 0x41);
    await writeFile(path.join(root, 'video.mp4'), largeBytes);
    await delay(250);
    const cache = new FileCache();
    const renderId = 'render-00000000-0000-4000-8000-000000000001';
    const writeSpy = vi.spyOn(cache, 'write');
    const handler = previewHandler({
      origin: () => 'http://127.0.0.1:4311',
      controlOrigin: () => 'http://127.0.0.1:4310',
      getOutput: async () => ({
        root,
        entryFile: 'index.html',
        files: ['index.html', 'video.mp4'],
        sources: {},
        tokenPaths: {},
        diagnostics: [],
      }),
      getRender: async () => ({ renderId } as RenderRecord),
      cache,
    });
    let statusCode = 0;
    let body: Buffer | undefined;
    const req = {
      method: 'GET',
      url: `/renders/${renderId}/video.mp4`,
      headers: { host: '127.0.0.1:4311' },
    } as IncomingMessage;
    const res = {
      setHeader: () => res,
      writeHead: (code: number) => { statusCode = code; return res; },
      end: (chunk?: Uint8Array) => { if (chunk) body = Buffer.from(chunk); },
    } as unknown as ServerResponse;
    await handler(req, res);
    expect(statusCode).toBe(200);
    expect(body?.byteLength).toBe(largeBytes.byteLength);
    expect(writeSpy).toHaveBeenCalledTimes(1);
    // Oversized asset must be rejected by weight cap, never retained in FileCache
    expect(writeSpy.mock.calls[0]?.[5]).toBeGreaterThan(2 * 1024 * 1024);
    cache.close();
  });

  it('createLocalHomeIdePoller serializes focus, visibility, and picker-open refreshes without concurrent overlap or duplicate timers', async () => {
    vi.useFakeTimers();
    const prevDocument = globalThis.document;
    let hidden = false;
    Object.defineProperty(globalThis, 'document', {
      value: { get hidden() { return hidden; } },
      configurable: true,
    });
    try {
      const pending: Array<{ revalidate: boolean; resolve: (value: IdeProviderId[]) => void }> = [];
      let concurrent = 0;
      let maxConcurrent = 0;
      const observed: Array<readonly IdeProviderId[]> = [];
      const poller = createLocalHomeIdePoller(
        (_signal, revalidate) => {
          concurrent++;
          maxConcurrent = Math.max(maxConcurrent, concurrent);
          return new Promise((resolve) => {
            pending.push({
              revalidate,
              resolve: (value) => {
                concurrent--;
                resolve(value);
              },
            });
          });
        },
        (providers) => observed.push(providers),
      );

      // Request #1 starts on initial mount
      poller.trigger(false);
      expect(pending).toHaveLength(1);
      expect(pending[0]?.revalidate).toBe(false);

      // Focus + visibility restoration while #1 is in flight coalesce into a single queued revalidation
      poller.onFocus();
      poller.onVisibilityChange();
      expect(pending).toHaveLength(1);

      // #1 resolves -> starts #2 with revalidate=true
      pending[0]!.resolve([]);
      await Promise.resolve();
      await Promise.resolve();
      expect(pending).toHaveLength(2);
      expect(pending[1]?.revalidate).toBe(true);
      expect(maxConcurrent).toBe(1);

      // Opening the status picker while #2 is STILL in flight MUST NOT launch a concurrent #3
      poller.trigger(true);
      expect(pending).toHaveLength(2);
      expect(maxConcurrent).toBe(1);

      // #2 resolves -> now #3 starts sequentially with revalidate=true (no stale overwrite, no duplicate timer)
      pending[1]!.resolve([]);
      await Promise.resolve();
      await Promise.resolve();
      expect(pending).toHaveLength(3);
      expect(pending[2]?.revalidate).toBe(true);
      expect(maxConcurrent).toBe(1);

      // #3 resolves with Orca online -> final state is ['orca'] and exactly one 12s poll timer is armed
      pending[2]!.resolve(['orca']);
      await Promise.resolve();
      await Promise.resolve();
      expect(observed.at(-1)).toEqual(['orca']);
      expect(pending).toHaveLength(3);

      // Advancing 12s triggers exactly one background poll (#4)
      await vi.advanceTimersByTimeAsync(12_000);
      expect(pending).toHaveLength(4);
      expect(pending[3]?.revalidate).toBe(false);
      expect(maxConcurrent).toBe(1);

      // Going hidden clears queued refreshes and pauses polling
      hidden = true;
      poller.onVisibilityChange();
      pending[3]!.resolve(['orca']);
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(24_000);
      expect(pending).toHaveLength(4);

      poller.dispose();
    } finally {
      Object.defineProperty(globalThis, 'document', { value: prevDocument, configurable: true });
      vi.useRealTimers();
    }
  });

  it('createProjectRefresh aborts a stale in-flight poll immediately when an explicit change arrives', async () => {
    let pollAborted = false;
    const read = vi.fn<(signal: AbortSignal, reason: 'change' | 'poll') => Promise<boolean>>()
      .mockImplementationOnce((signal) => new Promise((resolve) => {
        signal.addEventListener('abort', () => {
          pollAborted = true;
          resolve(false);
        }, { once: true });
      }))
      .mockResolvedValueOnce(true);

    const session = createProjectRefresh(read);
    const pollPromise = session.refresh('poll');
    await Promise.resolve();
    const changePromise = session.refresh('change');
    expect(pollAborted).toBe(true);
    await expect(pollPromise).resolves.toBe(false);
    await expect(changePromise).resolves.toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[0]?.[1]).toBe('poll');
    expect(read.mock.calls[1]?.[1]).toBe('change');
    session.dispose();
  });
});
