import { AsyncLocalStorage } from 'node:async_hooks';
import type { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type BrowserServer, type BrowserContextOptions, type Page } from '@playwright/test';
import { strFromU8, unzipSync, zipSync } from 'fflate';
import sharp from 'sharp';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { inspectedStylePropertySchema, renderRecordSchema, type RenderRecord } from '../../src/contracts/render.js';
import { z } from 'zod';
import { DesignError, relativePathSchema } from '../../src/contracts/common.js';
import { atomicProjectWrite, createWorkspaceService } from '../../src/project/index.js';
import { screenshotDesignSystem } from '../../src/render/design-system-screenshot.js';
import { createRendererService } from '../../src/render/index.js';
import { inputReferences, resolveInputReference } from '../../src/render/input-references.js';
import { prepareRenderInputs, readRenderSelection } from '../../src/render/inputs.js';
import { RENDERER_VERSION } from '../../src/render/module-policy.constants.js';
import { assertOutputExists, loadPreviewOutput, replayOutputManifest } from '../../src/render/preview-output-store.js';
import { persistedBuiltOutputSchema } from '../../src/render/build.schemas.js';
import { closeReplayChromium } from '../../src/render/replay-chromium.js';
import { ResourceStore } from '../../src/render/resources.js';
import { executeViteBuild } from '../../src/render/vite-build.js';
import { VitePool } from '../../src/render/vite-pool.js';
import { verifyDrawingRenders } from '../../src/review/drawing-observation.js';
import { drawingCrop } from '../../src/review/drawing-crop.js';
import { createDrawingGeometrySchema, type Thread } from '../../src/contracts/review.js';
import { createReviewService } from '../../src/review/index.js';
import {
  assetFont, barrel, boardId, browserContext, canonicalJson, controlledImports, dsViewport, isCollisionBoard,
  fileHashes, fonts, makeLegacyDesignSystem, makeLegacyProject, projects, releasePackageGraph,
  releaseSha, scenarioFor, sha256, themes, viewport, type BoardName, type ProjectName,
} from '../fixtures/render-adapter-legacy.js';

// All production capture paths use the same pinned Playwright-managed Chromium.
vi.mock('../../src/render/system-chromium.js', () => ({ findSystemChromium: async () => undefined }));

// Legacy Vite includes the stage path in JS comments and chunk hashes.
// Use a stable relative renderer path and repeatable service-issued IDs.
const uuidSeed = new AsyncLocalStorage<{ scope: string; next: number }>();
vi.mock(import('node:crypto'), async (load) => {
  const crypto = await load();
  const deterministic: typeof randomUUID = options => {
    const seed = uuidSeed.getStore();
    if (!seed) return crypto.randomUUID(options);
    const hex = crypto.createHash('sha256').update(`${seed.scope}:${seed.next++}`).digest('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  };
  return { ...crypto, randomUUID: deterministic };
});

function fixtureIds<T>(scope: string, action: () => Promise<T>) {
  return uuidSeed.run({ scope, next: 0 }, action);
}

type Resolution = {
  importer: string | null; specifier: string;
  result: { target: string | null } | { code: string; message: string };
};
const resolutionProbe = new AsyncLocalStorage<{ specifier: string; events: Resolution[] }>();

vi.mock(import('vite'), async (load) => {
  const vite = await load();
  return { ...vite, build: (config: Parameters<typeof vite.build>[0]) => {
    const probe = resolutionProbe.getStore();
    if (!probe) return vite.build(config);
    const root = required(config?.root, 'Vite resolution probe root');
    const member = (id: string | undefined) => id === undefined ? null : path.relative(root, id);
    const plugins = (config?.plugins ?? []).map(plugin => {
      if (!plugin || typeof plugin !== 'object' || !('name' in plugin) || plugin.name !== 'helpra-closed-inputs' || !('resolveId' in plugin)) return plugin;
      const resolve = plugin.resolveId;
      if (typeof resolve !== 'function') throw new Error('Legacy Vite guard has no resolver hook');
      return { ...plugin, async resolveId(this: ThisParameterType<typeof resolve>, ...args: Parameters<typeof resolve>) {
        const [specifier, importer] = args;
        if (specifier !== probe.specifier) return resolve.apply(this, args);
        const edge = { specifier, importer: member(importer) };
        try {
          const result = await resolve.apply(this, args);
          probe.events.push({ ...edge, result: { target: member(typeof result === 'string' ? result : result && typeof result === 'object' ? result.id : undefined) } });
          return result;
        } catch (error) {
          if (error instanceof DesignError) probe.events.push({ ...edge, result: { code: error.code, message: error.message } });
          throw error;
        }
      } } satisfies import('vite').Plugin;
    });
    return vite.build({ ...config, plugins });
  } };
});

// Probe the release's guard with the worker's exact inputs. The real worker
// still supplies the emitted files and diagnostics used by the parity test.
async function observeWorker<T>(work: () => Promise<T>, alias?: string) {
  const events: Resolution[] = [];
  const workerBuild = VitePool.prototype.build;
  const worker = vi.spyOn(VitePool.prototype, 'build').mockImplementation(async function (this: VitePool, params, signal) {
    if (alias) {
      const outDir = params.outDir + '-probe';
      try {
        await resolutionProbe.run({ specifier: alias, events }, () => executeViteBuild({ ...params, outDir }));
      } catch (error) {
        if (!(error instanceof DesignError) || !events.some(edge => 'code' in edge.result && edge.result.code === error.code)) throw error;
      } finally { await rm(outDir, { recursive: true, force: true }); }
    }
    return workerBuild.call(this, params, signal);
  });
  try {
    const result = await work();
    return { result, workerBuilds: worker.mock.calls.length,
      resolution: [...new Map(events.map(edge => [JSON.stringify(edge), edge])).values()] };
  } finally { worker.mockRestore(); }
}

type Files = Record<string, Uint8Array>;
const regenerate = process.env.HELPRA_FREEZE_LEGACY === '1';
const fixtureUrl = (name: string) => new URL(`../fixtures/${name}`, import.meta.url);
const expectedFile = 'render-adapter-legacy.expected.json';
const profileFile = 'render-legacy-release-profile.json';
const observationFile = 'render-legacy-observation.zip';
const pixelFile = 'render-legacy-pixels.zip';
const json = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const required = <T>(value: T | undefined, label: string): T => {
  if (value === undefined) throw new Error(`Missing ${label}`);
  return value;
};
const getFile = (files: Files, name: string) => required(files[name], name);
const text = (bytes: Uint8Array) => strFromU8(bytes);
const parse = (bytes: Uint8Array): unknown => JSON.parse(text(bytes));
const readGolden = (name: string) => readFile(fixtureUrl(name));
const loopback = '127.0.0.1';
const rendererScratch = 'node_modules/.helpra-legacy-render-parity';
const scratch = fileURLToPath(new URL(`../../${rendererScratch}`, import.meta.url));
let ownedScratch = false;
let browser: Browser;
let browserServer: BrowserServer;

type BrowserRole = 'control' | 'dsCapture' | 'replay';
type Transpile = { fileName?: string; jsx?: string; module?: string; target?: string };
const browserProfileProbe = new AsyncLocalStorage<{
  role: BrowserRole; profile?: Awaited<ReturnType<typeof measureBrowserProfile>>;
}>();
// Native Vite callbacks do not inherit the test's AsyncLocalStorage scope.
let dsTranspile: Transpile[] | undefined;

vi.mock(import('typescript'), async (load) => {
  const ts = await load();
  return { ...ts, transpileModule: (...args: Parameters<typeof ts.transpileModule>) => {
    const options = args[1]?.compilerOptions;
    dsTranspile?.push({
      fileName: args[1]?.fileName,
      jsx: options?.jsx === undefined ? undefined : ts.JsxEmit[options.jsx],
      module: options?.module === undefined ? undefined : ts.ModuleKind[options.module],
      target: options?.target === undefined ? undefined : ts.ScriptTarget[options.target],
    });
    return ts.transpileModule(...args);
  } };
});

function launchFlags(argv: string[]) {
  return argv.filter(arg => arg.startsWith('--') && !arg.startsWith('--user-data-dir='));
}

async function directChildren() {
  const children = await readFile(`/proc/self/task/${process.pid}/children`, 'utf8');
  return children.trim().split(/\s+/).filter(Boolean);
}

async function directChromiumFlags(before: string[]) {
  for (const pid of await directChildren()) {
    if (before.includes(pid)) continue;
    const commandLine = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch((error: unknown) => {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return '';
      throw error;
    });
    // On Linux headless Chromium can fold argv into a single process title.
    const argv = commandLine.split('\0').flatMap(arg => arg.split(/ (?=--[a-z])/));
    if (argv.includes('--remote-debugging-pipe')) return launchFlags(argv);
  }
  throw new Error('DS capture Chromium process was not observed');
}

async function measureBrowserProfile(instance: Browser, page: Page, options: BrowserContextOptions, role: BrowserRole, flags: string[]) {
  const session = await page.context().newCDPSession(page);
  try {
    const actual = await page.evaluate(async () => {
      await document.fonts.ready;
      const fontRules = Array.from(document.styleSheets).flatMap(sheet => Array.from(sheet.cssRules)
        .filter((rule): rule is CSSFontFaceRule => rule instanceof CSSFontFaceRule)
        .flatMap(rule => Array.from(rule.style.getPropertyValue('src').matchAll(/url\(["']?([^"')]+)["']?\)/g),
          match => new URL(match[1] ?? '', sheet.href ?? document.baseURI).href)));
      return {
        viewport: { width: innerWidth, height: innerHeight }, dpr: devicePixelRatio, locale: navigator.language,
        intlLocale: Intl.DateTimeFormat().resolvedOptions().locale, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
        faces: Array.from(document.fonts, font => ({ family: font.family, range: font.unicodeRange, status: font.status })),
        fontRules,
      };
    });
    const { fontRules, ...context } = actual;
    expect(context.faces).toHaveLength(fonts.length);
    expect(context.faces.every(face => face.status === 'loaded')).toBe(true);
    await session.send('DOM.enable');
    await session.send('CSS.enable');
    const { root } = z.object({ root: z.object({ nodeId: z.number() }) }).parse(await session.send('DOM.getDocument'));
    const { nodeId } = z.object({ nodeId: z.number() }).parse(await session.send('DOM.querySelector', {
      nodeId: root.nodeId, selector: role === 'dsCapture' ? 'article h1' : '[data-design-id="sample"]',
    }));
    const { fonts: paintedFonts } = z.object({ fonts: z.array(z.object({
      familyName: z.string(), postScriptName: z.string(), isCustomFont: z.boolean(), glyphCount: z.number().positive(),
    })) }).parse(await session.send('CSS.getPlatformFontsForNode', { nodeId }));
    expect(paintedFonts.length).toBeGreaterThan(0);
    expect(paintedFonts.every(font => font.isCustomFont)).toBe(true);

    const fontSha256 = await Promise.all(fontRules.map(async href => {
      const url = new URL(href);
      expect(url.protocol === 'data:' || url.origin === new URL(page.url()).origin).toBe(true);
      const response = await fetch(url);
      expect(response.ok).toBe(true);
      return sha256(new Uint8Array(await response.arrayBuffer()));
    }));
    expect(fontSha256).toHaveLength(fonts.length);
    return { chromium: instance.version(), executable: 'Playwright-managed Chromium headless shell', flags,
      contextOptions: options, context, paintedFonts, fontSha256: fontSha256.sort() };
  } finally { await session.detach(); }
}

function observeBrowser(instance: Browser, flags: string[]): Browser {
  const openContext = instance.newContext.bind(instance);
  vi.spyOn(instance, 'newContext').mockImplementation(async (options = {}) => {
    const context = await openContext(options);
    const probe = browserProfileProbe.getStore();
    if (probe) context.on('page', page => {
      const screenshot = page.screenshot.bind(page);
      vi.spyOn(page, 'screenshot').mockImplementation(async settings => {
        const png = await screenshot(settings);
        probe.profile = await measureBrowserProfile(instance, page, options, probe.role, flags);
        return png;
      });
    });
    return context;
  });
  return instance;
}

async function withBrowserProfile<T>(role: BrowserRole, work: () => Promise<T>) {
  const probe: NonNullable<ReturnType<typeof browserProfileProbe.getStore>> = { role };
  const transpile: Transpile[] = [];
  if (role === 'dsCapture') dsTranspile = transpile;
  try {
    const result = await browserProfileProbe.run(probe, work);
    return { result, profile: required(probe.profile, role + ' Chromium/profile'), transpile };
  } finally { dsTranspile = undefined; }
}

beforeAll(async () => {
  if (regenerate) assertBaselineSource();
  vi.stubEnv('TZ', browserContext.timezoneId);
  await mkdir(scratch);
  ownedScratch = true;
  browserServer = await chromium.launchServer({ host: loopback, headless: true });
  browser = observeBrowser(await chromium.connect(browserServer.wsEndpoint()), launchFlags(browserServer.process().spawnargs));
  const launch = chromium.launch.bind(chromium);
  const launchServer = chromium.launchServer.bind(chromium);
  const connect = chromium.connect.bind(chromium);
  const serverFlags = new Map<string, string[]>();
  vi.spyOn(chromium, 'launchServer').mockImplementation(async options => {
    const server = await launchServer(options);
    serverFlags.set(server.wsEndpoint(), launchFlags(server.process().spawnargs));
    server.once('close', () => serverFlags.delete(server.wsEndpoint()));
    return server;
  });
  vi.spyOn(chromium, 'launch').mockImplementation(async options => {
    const before = await directChildren();
    const instance = await launch(options);
    try { return observeBrowser(instance, await directChromiumFlags(before)); }
    catch (error) { await instance.close(); throw error; }
  });
  vi.spyOn(chromium, 'connect').mockImplementation(async options => {
    const endpoint = typeof options === 'string' ? options : options.wsEndpoint;
    const flags = required(serverFlags.get(required(endpoint, 'replay Chromium endpoint')), 'replay Chromium flags');
    const instance = await connect(options);
    return observeBrowser(instance, flags);
  });
});
afterAll(async () => {
  try {
    await browser?.close();
    if (browserServer) await closeReplayChromium(browserServer);
  } finally {
    if (ownedScratch) await rm(scratch, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, loopback, resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback listener');
  return `http://${loopback}:${address.port}`;
}

async function startServices(dir: string, name: ProjectName) {
  const root = path.join(dir, name);
  const stateDir = path.join(scratch, name);
  const workspace = await createWorkspaceService({ stateDir: path.join(dir, `${name}-registry`), watch: false });
  const project = await workspace.openRestoredProject(root, `wc-legacy-${name}`);
  await workspace.ensureSnapshot(project.workingCopyId, project.contentRevision);
  const renderer = createRendererService({ workspace, stateDir, mode: 'local' });
  const preview = createServer((request, response) => { void renderer.handlePreview(request, response); });
  const control = createServer((_request, response) => response.end('Legacy fixture control'));
  const [previewOrigin, controlOrigin] = await Promise.all([listen(preview), listen(control)]);
  renderer.setOrigins({ previewOrigin, controlOrigin });
  const evidence = { ...renderer, getValidation: async () => { throw new Error('Fixture does not use a validation report'); } };
  const review = createReviewService(workspace, { evidence });
  return { root, stateDir, project, workspace, renderer, evidence, review, controlOrigin,
    async close() {
      await renderer.close();
      await workspace.close();
      await Promise.all([preview, control].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    },
  };
}

type Services = Awaited<ReturnType<typeof startServices>>;

async function usingProject<T>(name: ProjectName, run: (services: Services, dir: string) => Promise<T>) {
  const dir = await mkdtemp(path.join(tmpdir(), 'helpra-legacy-parity-'));
  let services: Services | undefined;
  try {
    await makeLegacyProject(path.join(dir, name), name);
    services = await startServices(dir, name);
    return await run(services, dir);
  } finally {
    await services?.close();
    await rm(path.join(scratch, name), { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  }
}

function normalizeIds(value: string, record: RenderRecord, controlOrigin: string) {
  return value.replaceAll(record.renderId, '<renderId>').replaceAll(record.channelId, '<channelId>').replaceAll(controlOrigin, '<controlOrigin>');
}

function normalizeOutput(files: Files, record: RenderRecord, controlOrigin: string): Files {
  return Object.fromEntries(Object.entries(files).map(([file, bytes]) => [
    file, /\.(?:html|js|css|json|svg)$/.test(file) ? Buffer.from(normalizeIds(text(bytes), record, controlOrigin)) : bytes,
  ]));
}

async function pixels(png: Uint8Array) {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  expect(info.channels).toBe(4);
  return { rgba: data, size: { width: info.width, height: info.height }, sha256: sha256(data) };
}

const styles = [...inspectedStylePropertySchema.options, 'letter-spacing', 'outline-color', 'outline-width', 'color-scheme'];

async function measurePage(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(Array.from(document.images, image => image.decode()));
  });
  return page.evaluate(properties => {
    const targets = [document.documentElement, document.body, ...document.querySelectorAll(
      '[data-design-id],fixture-badge,.hd-screen-heading,.hd-screen-button-primary',
    )];
    return {
      dom: document.body.innerHTML,
      htmlAttributes: Object.fromEntries(Array.from(document.documentElement.attributes, ({ name, value }) => [name, value])),
      bodyAttributes: Object.fromEntries(Array.from(document.body.attributes, ({ name, value }) => [name, value])),
      theme: document.documentElement.dataset.theme,
      readiness: Reflect.get(window, '__HELPRA_SCENARIO_READY__') === true,
      viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
      locale: navigator.language,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      computed: targets.map(node => {
        const computed = getComputedStyle(node);
        return {
          element: node.tagName,
          style: Object.fromEntries(properties.map(property => [property, computed.getPropertyValue(property.replace(/[A-Z]/g, match => '-' + match.toLowerCase()))])),
          shadow: node.shadowRoot?.innerHTML ?? null,
          rect: node.getBoundingClientRect().toJSON(),
        };
      }),
    };
  }, styles);
}

async function visitPreview(record: RenderRecord, name: BoardName, run: (page: Page) => Promise<void> = async () => {}) {
  const url = required(record.previewUrl, 'ready preview URL');
  const page = await browser.newPage({ ...browserContext, serviceWorkers: 'block' });
  try {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => new URL(route.request().url()).origin === new URL(url).origin ? route.continue() : route.abort());
    expect((await page.goto(url))?.status()).toBe(200);
    if (['named', 'default'].includes(name)) await page.getByText('Selected fixture · 7').waitFor();
    if (name === 'component') await page.getByText('Web Component').waitFor();
    await run(page);
    const view = await measurePage(page);
    const png = await page.screenshot({ animations: 'disabled' });
    expect(errors).toEqual([]);
    return { view: { ...view, dom: view.dom.replaceAll(record.renderId, '<renderId>').replaceAll(record.channelId, '<channelId>') }, ...await pixels(png) };
  } finally { await page.close(); }
}

async function preparedInputs(h: Services, name: BoardName, theme: typeof themes[number]) {
  const reader = await h.workspace.openSnapshot(h.project.workingCopyId, h.project.contentRevision, { requireSaved: true, readOnly: true });
  const selection = await readRenderSelection(reader, boardId(name));
  const prepared = await prepareRenderInputs(reader, selection, theme);
  const owner = selection.artboard.entrypoint.path;
  const source = required(prepared.inputs.get(owner), owner);
  const references = inputReferences(owner, source).map(reference => ({ ...reference,
    target: resolveInputReference(owner, reference, reader.members, prepared.componentDirs, prepared.importSpecifier) ?? null,
  }));
  return { prepared, references, barrelInInventory: reader.members.has(barrel) };
}

async function outputMembers(h: Services, record: RenderRecord) {
  const output = await loadPreviewOutput(h.stateDir, record);
  await assertOutputExists(output);
  const { root } = output;
  const manifest = persistedBuiltOutputSchema.parse(output);
  const files: Files = Object.fromEntries(await Promise.all(
    manifest.files.map(async file => [file, await readFile(path.join(root, file))] as const),
  ));
  return { root, manifest, files };
}

async function sampleBoard(h: Services, name: BoardName, theme: typeof themes[number], allPixels: Files) {
  const { prepared, references, barrelInInventory } = await preparedInputs(h, name, theme);
  const { result: record, workerBuilds, resolution } = await observeWorker(() => fixtureIds(`build:${name}:${theme}`, () => h.renderer.render({
    workingCopyId: h.project.workingCopyId, artboardId: boardId(name), theme, scenario: scenarioFor(name),
    contentRevision: h.project.contentRevision,
  })), isCollisionBoard(name) ? prepared.importSpecifier : undefined);
  if (isCollisionBoard(name)) {
    const importer = name === 'generated-react' ? /^__helpra-entry\.js$/ : /^src\/(reached|unreached)\.html\?html-proxy/;
    const specifier = name === 'generated-react' ? 'react' : 'lucide-react';
    expect(resolution).toHaveLength(1);
    expect(resolution[0]).toMatchObject({ importer: expect.stringMatching(importer), specifier });
  }
  const summary = {
    status: record.status, rendererVersion: record.rendererVersion, dependencyDigest: record.dependencyDigest,
    diagnostics: record.diagnostics, contentRevision: record.contentRevision, theme, scenario: record.scenario, viewport: record.viewport,
    inputs: fileHashes(prepared.inputs), dependencyPaths: prepared.dependencies, workerBuilds, references,
    standardPublicScreen: prepared.standardPublicScreen, barrelInInventory,
    barrelInClosure: prepared.inputs.has(barrel),
  };
  expect(record.dependencyDigest).toBe(prepared.dependencyDigest);
  if (['passive', 'standard'].includes(name)) expect(workerBuilds).toBe(0);
  if (name === 'standard') expect(prepared.standardPublicScreen).toBe(true);
  if (name.startsWith('collision-')) {
    expect(barrelInInventory).toBe(true);
    expect(references.find(ref => ref.value === 'lucide-react')).toEqual({ value: 'lucide-react', kind: 'module', target: null });
    expect(prepared.inputs.has(barrel)).toBe(name === 'collision-reached');
  }
  if (name === 'generated-react') {
    expect(barrelInInventory).toBe(true);
    expect(prepared.importSpecifier).toBe('react');
    expect(prepared.inputs.has(barrel)).toBe(false);
    expect(references.some(ref => ref.value === 'react')).toBe(false);
  }
  if (name === 'collision-unreached' || name === 'generated-react') {
    expect(workerBuilds).toBe(1);
    expect(record).toMatchObject({ status: 'failed', diagnostics: [
      { code: 'missing_reference', message: 'Shared library entry is outside the verified closure', severity: 'error' },
    ] });
    expect(resolution[0]?.result).toEqual({ code: 'missing_reference', message: 'Shared library entry is outside the verified closure' });
    return { record, facts: { ...summary, build: { resolution } } };
  }
  expect(record.status, JSON.stringify(record.diagnostics)).toBe('ready');
  const { manifest, files } = await outputMembers(h, record);
  const shot = await visitPreview(record, name);
  const inspection = await h.renderer.inspectDom({ renderId: record.renderId });
  const { renderId: _renderId, ...inspect } = inspection;
  if (name !== 'standard') expect(inspect.nodes.find(node => node.nodeId === 'sample')?.source).toMatchObject({
    hash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/), line: expect.any(Number),
  });
  if (name === 'inline') {
    expect(references.filter(ref => ref.kind === 'module').map(ref => ref.value)).toEqual(controlledImports);
    expect(shot.view.dom).toContain('All seven imports');
  }
  if (name === 'collision-reached') {
    expect(references).toContainEqual({ value: '../components/index.ts', target: barrel, kind: 'module' });
    expect(resolution[0]?.result).toEqual({ target: barrel });
    expect(shot.view.bodyAttributes['data-independent']).toBe('Barrel wraps legacy leaf');
    expect(shot.view.bodyAttributes['data-leaf']).toBe('legacy leaf');
    expect(shot.view.dom).toContain('>Barrel wraps legacy leaf</main>');
  }
  let updatedProps;
  if (name === 'named') {
    const props = await visitPreview(record, name, async page => {
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('helpra-scenario-props', { detail: { label: 'Override props' } })));
      await page.getByText('Override props · 7').waitFor();
    });
    expect(props.view.dom).toContain('Override props · 7');
    allPixels[`${name}-${theme}-props.rgba`] = props.rgba;
    updatedProps = { view: props.view, rgba: { sha256: props.sha256, size: props.size } };
  }
  if (name === 'passive' && theme === 'light') {
    const changed = await visitPreview(record, name, async page => {
      await page.addStyleTag({ content: '[data-design-id="sample"] { background-color: #ff00ff !important; }' });
    });
    expect(changed.view.computed).not.toEqual(shot.view.computed);
    expect(changed.sha256).not.toBe(shot.sha256);
  }
  allPixels[`${name}-${theme}.rgba`] = shot.rgba;
  const { renderId: _diskRenderId, ...output } = manifest;
  return { record, facts: { ...summary, build: {
    ...output, hashes: fileHashes(Object.entries(normalizeOutput(files, record, h.controlOrigin))),
    ...(name === 'collision-reached' ? { resolution } : {}),
  }, view: shot.view, inspect, ...(updatedProps ? { updatedProps } : {}), rgba: { size: shot.size, sha256: shot.sha256 } } };
}

async function sampleDesignSystem(h: Services, dir: string, allPixels: Files) {
  const root = path.join(dir, 'system');
  await makeLegacyDesignSystem(root, h.root);
  const { systemId } = await h.workspace.registerDesignSystem({ rootPath: root });
  const store = new ResourceStore(h.workspace.stateDir);
  const captures = [];
  for (const theme of themes) {
    const { result: capture, profile, transpile } = await withBrowserProfile('dsCapture', () => screenshotDesignSystem(h.workspace, { systemId, componentId: 'component-legacy', section: 'components', themeId: theme }));
    const shot = await pixels((await store.read(capture.resource.id)).bytes);
    expect(shot.size).toEqual(dsViewport);
    expect(capture.themeIds).toEqual([theme]);
    allPixels[`ds-${theme}.rgba`] = shot.rgba;
    captures.push({ profile, transpile, themeIds: capture.themeIds, contentRevision: capture.contentRevision, rgba: { size: shot.size, sha256: shot.sha256 } });
  }
  expect(captures[0]?.rgba.sha256).not.toBe(captures[1]?.rgba.sha256);
  return captures;
}

async function exportOffline(h: Services): Promise<Files> {
  const result = await fixtureIds('offline', () => h.renderer.exportProject({
    workingCopyId: h.project.workingCopyId, contentRevision: h.project.contentRevision, format: 'html',
    scope: { kind: 'artboards', ids: [boardId('passive'), boardId('inline')] },
  }));
  return unzipSync((await h.renderer.readResource(required(result.files[0], 'offline package').resource.id)).bytes);
}

const offlineMime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
};

async function playOffline(files: Files) {
  const origin = 'https://legacy-offline.invalid';
  const page = await browser.newPage({ ...browserContext, offline: true, serviceWorkers: 'block' });
  try {
    const failures: string[] = [];
    await page.route('**/*', route => {
      const request = new URL(route.request().url());
      const file = request.pathname.slice(1);
      const data = request.origin === origin ? files[file] : undefined;
      if (data) return route.fulfill({ contentType: required(offlineMime[path.extname(file)], `offline MIME for ${file}`), body: Buffer.from(data) });
      failures.push(file);
      return route.abort();
    });
    const entries = ['artboards/artboard-passive/src/pages/passive.html', 'artboards/artboard-inline/src/inline.html'];
    const data = [];
    for (const entry of entries) {
      expect((await page.goto(`${origin}/${entry}`))?.status()).toBe(200);
      await page.locator('main[data-design-id="sample"]').waitFor();
      expect(await page.evaluate(() => '__HELPRA_DESIGN_INSPECT__' in window)).toBe(false);
      data.push(await measurePage(page));
    }
    expect(data[0]?.dom).toContain('Вложенный фрагмент');
    expect(data[1]?.dom).toContain('All seven imports');
    expect(failures).toEqual([]);
    return data;
  } finally { await page.close(); }
}

function offlineFacts(files: Files) {
  // The package mapping contains generated render IDs. Its path and all other
  // package members are stable.
  return fileHashes(Object.entries(files).map(([name, bytes]) => [
    name, name === 'mapping.json' ? Buffer.from(text(bytes).replace(/"renderId": "render-[a-f0-9-]{36}"/g, '"renderId": "<renderId>"')) : bytes,
  ]));
}

async function sampleAll() {
  const allPixels: Files = {};
  const boards: Array<{ name: BoardName } & Awaited<ReturnType<typeof sampleBoard>>['facts']> = [];
  let offline;
  let offlineFiles: Files | undefined;
  let designSystem: Awaited<ReturnType<typeof sampleDesignSystem>> | undefined;
  let controlProfile: Awaited<ReturnType<typeof measureBrowserProfile>> | undefined;
  let replayProfile: Awaited<ReturnType<typeof measureBrowserProfile>> | undefined;
  for (const name of Object.keys(projects) as ProjectName[]) {
    await usingProject(name, async (h, dir) => {
      for (const board of projects[name]) {
        for (const theme of themes) {
          const { facts, record } = await sampleBoard(h, board, theme, allPixels);
          boards.push({ name: board, ...facts });
          if (board === 'named' && theme === 'light') {
            controlProfile = (await withBrowserProfile('control', () => visitPreview(record, board))).profile;
            replayProfile = (await withBrowserProfile('replay', () => captureObservation(h, record))).profile;
          }
        }
      }
      if (name === 'main') {
        designSystem = await sampleDesignSystem(h, dir, allPixels);
        offlineFiles = await exportOffline(h);
        offline = { files: offlineFacts(offlineFiles), views: await playOffline(offlineFiles) };
      }
    });
  }
  const ds = required(designSystem, 'DS captures');
  return { facts: { boards, designSystem: ds.map(({ profile: _profile, transpile: _transpile, ...capture }) => capture), offline },
    allPixels, offlineFiles: required(offlineFiles, 'offline export'), browser: {
      control: required(controlProfile, 'control profile'),
      replay: required(replayProfile, 'replay profile'),
      dsCapture: ds.map(({ themeIds, profile, transpile }) => ({ themeIds, profile, transpile })),
    },
  };
}

interface ArchiveCase { project: ProjectName; board: BoardName; folder: string; alias?: string }
const archiveCases: ArchiveCase[] = [
  { project: 'main', board: 'named', folder: 'main' },
  { project: 'lucide', board: 'collision-reached', folder: 'lucide', alias: 'lucide-react' },
  { project: 'lucide', board: 'collision-unreached', folder: 'lucide-unreached', alias: 'lucide-react' },
  { project: 'react', board: 'generated-react', folder: 'react', alias: 'react' },
];

async function drawAndReview(h: Services, record: RenderRecord) {
  const { workingCopyId, artboardId, projectId, renderId, contentRevision, viewport, theme, scenario } = record;
  const observed = { renderId, contentRevision, viewport, theme, scenario, scroll: { x: 0, y: 0 } };
  const sample = (await h.renderer.inspectDom({ renderId, nodeId: 'sample' })).nodes[0];
  const targetRect = required(sample, 'review target').rect;
  const review = await h.review.createThread({
    workingCopyId, observed, target: { kind: 'node', artboardId, projectId, nodeId: 'sample', rect: targetRect },
    authorName: 'Fixture reviewer', body: 'Inspect the fixture sample.',
  }, 'human');
  const bounds = { x: 30, y: 30, width: 70, height: 40 };
  const drawing = await h.review.createThread({
    workingCopyId, observed, target: { kind: 'region', artboardId, projectId, rect: bounds },
    authorName: 'Fixture reviewer', body: 'Synthetic drawing observation.',
    drawingGeometry: {
      schemaVersion: 1, coordSpace: 'artboard-px', bounds, pin: { artboardId, x: 36, y: 36 },
      layers: [{ artboardId, viewport, strokes: [{ id: 'fixture-stroke', colorToken: 'copper', strokeWidth: 4, points: [{ x: 36, y: 36 }, { x: 83, y: 63 }] }] }],
    },
    drawingLayerRenders: [{ artboardId, renderId }],
  }, 'human');
  await h.review.drainOriginals();
  return { review, drawing };
}

const reviewPath = (id: string) => `.system/review/threads/${id}.json`;
const buildPath = (h: Services, record: RenderRecord) => path.join(h.stateDir, 'builds', record.renderId);
const recordPath = (h: Services, record: RenderRecord) => path.join(h.stateDir, 'renders', record.renderId + '.json');

async function captureObservation(h: Services, record: RenderRecord) {
  const capture = await h.renderer.captureRegion({
    workingCopyId: record.workingCopyId, renderId: record.renderId, scale: 1, rect: { x: 0, y: 0, ...viewport },
  });
  expect(capture).toMatchObject({ renderId: record.renderId, contentRevision: record.contentRevision, ...viewport });
  return pixels((await h.renderer.readResource(capture.resource.id)).bytes);
}

async function advanceNamedArtboard(h: Services, historical: RenderRecord) {
  await atomicProjectWrite(h.root, 'src/Named.tsx', 'export function Named() { return <p data-design-id="current-only">Current fixture revision</p>; }');
  const current = await h.workspace.revision(historical.workingCopyId);
  expect(current.contentRevision).not.toBe(historical.contentRevision);
  const oldSource = await h.workspace.readFile(historical.workingCopyId, 'src/Named.tsx', historical.contentRevision);
  expect(oldSource.content).toContain('data-design-id="sample"');
  expect((await h.workspace.readFile(historical.workingCopyId, 'src/Named.tsx')).content).toContain('data-design-id="current-only"');
  return current.contentRevision;
}

const drawingLayers = z.array(z.object({ artboardId: z.string(), renderId: z.string().nullable(), contentRevision: z.string() }));

async function captureDrawing(h: Services, record: RenderRecord, thread: Thread, comparePlain = false) {
  const { workingCopyId, renderId } = record;
  const drawingGeometry = createDrawingGeometrySchema.parse(thread.drawingGeometry);
  const observations = drawingLayers.parse(thread.extensions?.drawingLayerObservations);
  expect(thread.observed).toMatchObject({ renderId, contentRevision: record.contentRevision });
  expect(observations).toEqual([{ artboardId: record.artboardId, renderId, contentRevision: record.contentRevision }]);
  const verified = await verifyDrawingRenders({
    workingCopyId, observed: thread.observed, target: thread.target, body: 'Verify retained drawing',
    drawingGeometry, drawingLayerRenders: observations.map(({ artboardId, renderId }) => ({ artboardId, renderId })),
  }, record, h.evidence, true);
  expect(verified).toEqual(observations);
  const layer = required(drawingGeometry.layers.find(entry => entry.artboardId === record.artboardId), 'retained drawing layer');
  expect(await h.review.resolveThreadAnchor(workingCopyId, thread, renderId))
    .toMatchObject({ status: 'exact', rect: drawingGeometry.bounds });
  const rect = drawingCrop(layer);
  const request = { workingCopyId, renderId, rect, scale: 1 as const };
  const capture = await h.renderer.captureRegion(request, { drawingStrokes: layer.strokes, drawingTexts: layer.texts });
  expect(capture).toMatchObject({ renderId, contentRevision: record.contentRevision, rect });
  const drawn = await pixels((await h.renderer.readResource(capture.resource.id)).bytes);
  if (comparePlain) {
    const plain = await h.renderer.captureRegion(request);
    expect(drawn.sha256).not.toBe((await pixels((await h.renderer.readResource(plain.resource.id)).bytes)).sha256);
  }
  return drawn;
}

async function reviewFirst(h: Services, record: RenderRecord, reviewId?: string) {
  if (!reviewId) {
    const inspection = await h.renderer.inspectDom({ renderId: record.renderId });
    expect(inspection).toMatchObject({ renderId: record.renderId, contentRevision: record.contentRevision });
    expect(inspection.nodes.find(node => node.nodeId === 'sample')?.text).toBe('Barrel wraps legacy leaf');
    return;
  }
  const thread = await h.review.getThread(record.workingCopyId, reviewId);
  expect(thread.observed).toMatchObject({ renderId: record.renderId, contentRevision: record.contentRevision });
  const rect = 'verifiedNodeRect' in thread.observed ? thread.observed.verifiedNodeRect : undefined;
  expect(await h.review.resolveThreadAnchor(record.workingCopyId, thread, record.renderId))
    .toMatchObject({ status: 'exact', renderId: record.renderId, rect: required(rect, 'verified historical node rect') });
}

async function firstReplay(h: Services, record: RenderRecord, alias: string | undefined, reviewId?: string) {
  await expect(access(buildPath(h, record))).rejects.toMatchObject({ code: 'ENOENT' });
  const observed = await observeWorker(() => fixtureIds(`replay:${record.renderId}`, () => reviewFirst(h, record, reviewId)), alias);
  expect(observed.workerBuilds).toBe(1);
  return observed.resolution;
}

async function freezeObservation(offline: Files): Promise<Files> {
  const observation: Files = Object.fromEntries(Object.entries(offline).map(([file, bytes]) => [`offline/${file}`, bytes]));
  for (const { project, board, folder, alias } of archiveCases) {
    await usingProject(project, async (h, dir) => {
      const { result: record, resolution } = await observeWorker(() => fixtureIds(`observation:${folder}`, () => h.renderer.render({
        workingCopyId: h.project.workingCopyId, artboardId: boardId(board), scenario: scenarioFor(board),
      })), alias);
      observation[`${folder}/record.json`] = await readFile(recordPath(h, record));
      observation[`${folder}/resolution.json`] = json(resolution);
      if (board === 'collision-unreached' || board === 'generated-react') {
        expect(record.status).toBe('failed');
        return;
      }

      expect(record.status).toBe('ready');
      const output = await outputMembers(h, record);
      const original = await readFile(recordPath(h, record).replace(/\.json$/, '.output.json'));
      // The legacy loader discards the machine-local root. The emitted replay
      // manifest is already portable and is archived verbatim.
      expect(parse(original)).toEqual({ root: output.root, ...output.manifest });
      observation[`${folder}/output.json`] = json(output.manifest);
      observation[`${folder}/control-origin.json`] = json(h.controlOrigin);
      for (const [file, bytes] of Object.entries(output.files)) observation[`${folder}/files/${file}`] = bytes;
      const live = await captureObservation(h, record);
      observation[`${folder}/capture.rgba`] = live.rgba;
      let threads: { review: string; drawing: string } | undefined;
      let current = record.contentRevision;
      if (project === 'main') {
        const { review, drawing } = await drawAndReview(h, record);
        threads = { review: review.id, drawing: drawing.id };
        for (const id of Object.values(threads)) {
          observation[`${folder}/project/${reviewPath(id)}`] = await readFile(path.join(h.root, reviewPath(id)));
        }
        const drawn = await captureDrawing(h, record, drawing, true);
        observation[`${folder}/drawing.rgba`] = drawn.rgba;
        current = await advanceNamedArtboard(h, record);
      }
      observation[`${folder}/scene.json`] = json({ historical: record.contentRevision, current, threads });
      await h.close();
      await rm(buildPath(h, record), { recursive: true });
      const cold = await startServices(dir, project);
      try {
        expect(cold.project.contentRevision).toBe(current);
        const reopened = await cold.renderer.getRender(record.renderId);
        expect(await firstReplay(cold, reopened, alias, threads?.review)).toEqual(resolution);
        expect((await captureObservation(cold, reopened)).rgba.equals(live.rgba)).toBe(true);
        const replay = await outputMembers(cold, reopened);
        observation[`${folder}/${replayOutputManifest}`] = await readFile(path.join(replay.root, replayOutputManifest));
        observation[`${folder}/replay-origin.json`] = json(cold.controlOrigin);
        for (const [file, bytes] of Object.entries(replay.files)) observation[`${folder}/rebuilt/${file}`] = bytes;
      } finally { await cold.close(); }
    });
  }
  return observation;
}

function subtree(files: Files, prefix: string): Files {
  return Object.fromEntries(Object.entries(files).filter(([file]) => file.startsWith(prefix)).map(([file, bytes]) => [file.slice(prefix.length), bytes]));
}

async function restoreFiles(root: string, files: Files) {
  for (const [name, bytes] of Object.entries(files)) {
    const file = path.join(root, relativePathSchema.parse(name));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
}

async function verifyFailedCollision(cold: Services, entry: ArchiveCase, record: RenderRecord, resolution: unknown) {
  const persisted = await cold.renderer.getRender(record.renderId);
  expect(persisted).toEqual(record);
  const { result, resolution: repeated, workerBuilds } = await observeWorker(() => cold.renderer.render({
    workingCopyId: record.workingCopyId, artboardId: record.artboardId, contentRevision: record.contentRevision,
    scenario: record.scenario, theme: record.theme,
  }), required(entry.alias, 'collision alias'));
  expect(workerBuilds).toBe(1);
  expect(repeated).toEqual(resolution);
  expect(result).toMatchObject({ status: 'failed', dependencyDigest: record.dependencyDigest, diagnostics: record.diagnostics });
}

async function restoreObservation(h: Services, record: RenderRecord, archive: Files) {
  await restoreFiles(h.stateDir, { [`renders/${record.renderId}.json`]: getFile(archive, 'record.json') });
  if (record.status === 'failed') return;
  const envelope = getFile(archive, 'output.json');
  const originalOutput = subtree(archive, 'files/');
  await restoreFiles(h.stateDir, { [`renders/${record.renderId}.output.json`]: envelope });
  await restoreFiles(path.join(buildPath(h, record), 'output'), originalOutput);
  const restored = await outputMembers(h, record);
  expect(restored.manifest).toEqual(persistedBuiltOutputSchema.parse(parse(envelope)));
  expect(fileHashes(Object.entries(restored.files))).toEqual(fileHashes(Object.entries(originalOutput)));
  await restoreFiles(h.root, subtree(archive, 'project/'));
}

const archivedScene = z.object({
  historical: z.string(), current: z.string(), threads: z.object({ review: z.string(), drawing: z.string() }).optional(),
});

async function verifyReviewReplay(cold: Services, entry: ArchiveCase, record: RenderRecord, archive: Files, scene: z.infer<typeof archivedScene>) {
  const reopened = await cold.renderer.getRender(record.renderId);
  expect(cold.project.contentRevision).toBe(scene.current);
  expect(reopened.contentRevision).toBe(scene.historical);
  const resolution = await firstReplay(cold, reopened, entry.alias, scene.threads?.review);
  expect(resolution).toEqual(parse(getFile(archive, 'resolution.json')));

  // Direct verifier and capture are checks after the cold review resolver.
  await cold.renderer.verifySavedRender(reopened);
  await expect(cold.renderer.verifySavedRender({ ...reopened, dependencyDigest: 'sha256:' + '0'.repeat(64) }))
    .rejects.toMatchObject({ code: 'snapshot_unavailable' });
  expect((await captureObservation(cold, reopened)).rgba.equals(getFile(archive, 'capture.rgba'))).toBe(true);
  const rawReplay = getFile(archive, replayOutputManifest);
  const replayManifest = persistedBuiltOutputSchema.parse(parse(rawReplay));
  const rebuilt = await outputMembers(cold, reopened);
  expect(rebuilt.manifest).toEqual(replayManifest);
  expect(await readFile(path.join(rebuilt.root, replayOutputManifest))).toEqual(Buffer.from(rawReplay));
  const origin = z.string().parse(parse(getFile(archive, 'replay-origin.json')));
  expect(fileHashes(Object.entries(normalizeOutput(rebuilt.files, reopened, cold.controlOrigin))))
    .toEqual(fileHashes(Object.entries(normalizeOutput(subtree(archive, 'rebuilt/'), record, origin))));
  expect(await readFile(recordPath(cold, reopened).replace(/\.json$/, '.output.json')))
    .toEqual(Buffer.from(getFile(archive, 'output.json')));
}

async function verifyObservation(files: Files) {
  for (const entry of archiveCases) {
    const { project, board, folder } = entry;
    const archive = subtree(files, folder + '/');
    const record = renderRecordSchema.parse(parse(getFile(archive, 'record.json')));
    await usingProject(project, async (h, dir) => {
      expect(record).toMatchObject({ workingCopyId: h.project.workingCopyId, rendererVersion: RENDERER_VERSION, artboardId: boardId(board) });
      await restoreObservation(h, record, archive);
      const scene = record.status === 'ready' ? archivedScene.parse(parse(getFile(archive, 'scene.json'))) : undefined;
      if (scene?.threads) expect(await advanceNamedArtboard(h, record)).toBe(scene.current);
      await h.close();

      if (board === 'collision-reached') {
        const retained = await startServices(dir, project);
        try {
          const reopened = await retained.renderer.getRender(record.renderId);
          const { workerBuilds } = await observeWorker(() => reviewFirst(retained, reopened));
          expect(workerBuilds).toBe(0);
        } finally { await retained.close(); }
      }
      if (scene) await rm(buildPath(h, record), { recursive: true });
      const cold = await startServices(dir, project);
      try {
        if (scene) await verifyReviewReplay(cold, entry, record, archive, scene);
        else await verifyFailedCollision(cold, entry, record, parse(getFile(archive, 'resolution.json')));
      } finally { await cold.close(); }

      if (scene?.threads) {
        // A second cold restart gives drawing its own evicted output and inspect cache.
        await rm(buildPath(h, record), { recursive: true });
        const drawingService = await startServices(dir, project);
        try {
          expect(drawingService.project.contentRevision).toBe(scene.current);
          await expect(access(buildPath(drawingService, record))).rejects.toMatchObject({ code: 'ENOENT' });
          const reopened = await drawingService.renderer.getRender(record.renderId);
          const { drawing } = scene.threads;
          const saved = await drawingService.review.getThread(record.workingCopyId, drawing);
          expect(saved).toEqual(parse(getFile(archive, `project/${reviewPath(drawing)}`)));
          const observed = await observeWorker(() => fixtureIds(`drawing:${record.renderId}`, () => captureDrawing(drawingService, reopened, saved)));
          expect(observed.workerBuilds).toBe(1);
          expect(observed.result.rgba.equals(getFile(archive, 'drawing.rgba'))).toBe(true);
        } finally { await drawingService.close(); }
      }
    });
  }
}

async function releaseProfile(browser: Awaited<ReturnType<typeof sampleAll>>['browser']) {
  const fontsByPath = await Promise.all(fonts.map(async file => {
    const source = new URL(`../../src/project/demo-assets/fonts/${file}`, import.meta.url);
    return [assetFont(file), sha256(await readFile(source))] as const;
  }));
  const shippedFonts = Object.values(Object.fromEntries(fontsByPath)).sort();
  for (const sample of [browser.control, browser.replay, ...browser.dsCapture.map(({ profile }) => profile)]) {
    expect(sample.fontSha256).toEqual(shippedFonts);
    expect(sample.chromium).toBe(browser.control.chromium);
    expect(sample.context).toMatchObject({ dpr: 1, timezone: browserContext.timezoneId, locale: browserContext.locale });
  }
  for (const { transpile } of browser.dsCapture) expect(transpile).toEqual([
    { fileName: 'components/legacy-badge.js', jsx: 'ReactJSX', module: 'ESNext', target: 'ES2022' },
  ]);
  return {
    schemaVersion: 1, gitSha: releaseSha, rendererVersion: RENDERER_VERSION,
    digest: {
      implementation: 'src/render/inputs.ts', serialization: 'hashBytes(JSON.stringify(tuple))',
      tuple: ['CONTROLLED_DEPENDENCIES', 'entrypoint', 'scenario', 'background', 'componentDirs', 'system.importSpecifier',
        'dependencies', 'tokens.css', 'tokens.sortedTokenPathEntries', 'standardScreenBuild', 'emptySketch', 'archiveWorkspaceNavigation'],
    },
    node: process.version, platform: process.platform, architecture: process.arch,
    packages: await releasePackageGraph(),
    browser,
    fonts: Object.fromEntries(fontsByPath),
    build: {
      fixtureStatePath: rendererScratch,
      preview: { mode: 'production', base: './', configFile: false, publicDir: false, envDir: false, envPrefix: [],
        resolve: { preserveSymlinks: false }, css: { transformer: 'lightningcss', postcss: { plugins: [] } },
        define: { 'process.env.NODE_ENV': '"production"' }, oxc: { jsx: { runtime: 'automatic', importSource: 'react', development: false } },
        modulePreload: false, emptyOutDir: true, sourcemap: false, minify: false, assetsInlineLimit: 0, cssCodeSplit: false,
        reportCompressedSize: false, target: 'Vite default' },
      dsCapture: { configFile: false, publicDir: false, envDir: false, envPrefix: [], esbuild: false, write: false,
        minify: false, target: 'es2022', format: 'iife', codeSplitting: false, offline: true },
      worker: { slots: 2, heapMiB: 512, timeoutMs: 60000 },
    },
    cases: [
      ...Object.values(projects).flat().map(name => ({ name, scenario: scenarioFor(name), themes })),
      { name: 'design-system-capture', componentId: 'component-legacy', themes },
      { name: 'offline', artboards: ['passive', 'inline'], scenario: 'default', themes: ['light'] },
      ...archiveCases.map(({ board }) => ({ name: `retained-${board}`, scenario: scenarioFor(board), themes: ['light'] })),
    ],
  };
}

function assertPortable(files: Files) {
  // Scan every member, independent of its extension. BOM-aware decoding covers
  // UTF-16 text as well as ordinary UTF-8 and ASCII carried inside binary files.
  const forbidden = /(?:\/(?:tmp|var\/tmp|var\/folders|run\/user|home|root|Users)\/|file:\/\/\/|\b[A-Z]:[\\/]|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:ghp_|glpat-|sk-live-)[A-Za-z0-9_-]{12,})/i;
  for (const [file, bytes] of Object.entries(files)) {
    expect(relativePathSchema.safeParse(file).success, file).toBe(true);
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
    const decoded = new TextDecoder(encoding).decode(bytes).replaceAll('\\/', '/');
    if (forbidden.test(decoded)) throw new Error(`Non-portable path or credential in fixture member ${file}`);
  }
}

function assertBaselineSource() {
  // A fixture update is only allowed in a clean checkout of the source release.
  const git = (args: string[]) => execFileSync('git', args, { cwd: new URL('../..', import.meta.url), encoding: 'utf8' }).trim();
  expect(git(['rev-parse', 'HEAD'])).toBe(releaseSha);
  expect(git(['diff', 'HEAD', '--name-only'])).toBe('');
}

async function writeBaselines(values: Files) {
  assertBaselineSource();
  for (const [name, bytes] of Object.entries(values)) await writeFile(fixtureUrl(name), bytes, { flag: 'wx' });
}

test('matches two cold legacy render runs and the frozen RGBA', async () => {
  const first = await sampleAll();
  const profile = await releaseProfile(first.browser);
  if (!regenerate) expect(parse(await readGolden(profileFile))).toEqual(profile);
  const second = await sampleAll();
  expect(second.browser).toEqual(first.browser);
  expect(second.facts).toEqual(first.facts);
  expect(fileHashes(Object.entries(second.allPixels))).toEqual(fileHashes(Object.entries(first.allPixels)));
  for (const [file, bytes] of Object.entries(first.allPixels)) {
    expect(Buffer.from(getFile(second.allPixels, file)).equals(bytes), file).toBe(true);
  }

  const profileBytes = json(profile);
  const releaseProfileSha256 = sha256(canonicalJson(profile));
  if (regenerate) {
    const observation = await freezeObservation(first.offlineFiles);
    const observationBytes = zipSync(observation, { mtime: new Date('2020-01-01T00:00:00Z') });
    const pixelBytes = zipSync(first.allPixels, { mtime: new Date('2020-01-01T00:00:00Z') });
    await writeBaselines({
      [expectedFile]: json({ releaseProfileSha256, ...first.facts, observation: fileHashes(Object.entries(observation)),
        pixels: fileHashes(Object.entries(first.allPixels)) }),
      [profileFile]: profileBytes, [observationFile]: observationBytes, [pixelFile]: pixelBytes,
    });
  }

  const [frozenExpected, frozenProfile, observationBytes, pixelBytes] = await Promise.all(
    [expectedFile, profileFile, observationFile, pixelFile].map(readGolden),
  );
  const observation = unzipSync(required(observationBytes, observationFile));
  const frozenPixels = unzipSync(required(pixelBytes, pixelFile));
  expect(sha256(canonicalJson(parse(required(frozenProfile, profileFile))))).toBe(releaseProfileSha256);
  expect(parse(required(frozenExpected, expectedFile))).toEqual({
    releaseProfileSha256, ...first.facts, observation: fileHashes(Object.entries(observation)),
    pixels: fileHashes(Object.entries(first.allPixels)),
  });
  expect(fileHashes(Object.entries(frozenPixels))).toEqual(fileHashes(Object.entries(first.allPixels)));
  for (const [file, bytes] of Object.entries(first.allPixels)) {
    expect(Buffer.from(getFile(frozenPixels, file)).equals(bytes), file).toBe(true);
  }
  assertPortable({ ...observation, ...frozenPixels,
    [expectedFile]: required(frozenExpected, expectedFile), [profileFile]: required(frozenProfile, profileFile),
    'render-adapter-legacy.ts.txt': await readGolden('render-adapter-legacy.ts'),
  });
  const offline = subtree(observation, 'offline/');
  expect({ files: offlineFacts(offline), views: await playOffline(offline) }).toEqual(first.facts.offline);
}, 180_000);

test('portability rejects host paths in text regardless of member extension', () => {
  for (const sample of ['/tmp/stage', '/var/tmp/previews/', '/home/user/file', '/Users/user/file', 'file:///workspace/a', 'C:\\Users\\user', 'Z:/scratch']) {
    for (const encoding of ['utf8', 'utf16le'] as const) {
      const bytes = Buffer.from(encoding === 'utf16le' ? '\uFEFF' + sample : sample, encoding);
      expect(() => assertPortable({ 'artifact.unknown': bytes })).toThrow('Non-portable path');
    }
  }
});

test('verifies retained disk output, review and drawing after restart and eviction', async () => {
  await verifyObservation(unzipSync(await readGolden(observationFile)));
}, 90000);
