import type { Browser, BrowserContext, Page } from '@playwright/test';
import { untilAborted } from '../shared/until-aborted.js';
import { WorkBudget } from '../shared/work-budget.js';
import { findSystemChromium } from './system-chromium.js';
import { closeReplayChromium, closesPromptly, launchReplayChromium, type ReplayChromium } from './replay-chromium.js';
import { DesignError, type Diagnostic } from '../contracts/common.js';
import { domNodeSchema, MAX_INSPECTED_NODES, type DomInspection, type DomNode, type InspectDomInput, type RenderRecord } from '../contracts/render.js';
import type { PreviewCache } from './preview-cache.js';

export function readDocumentSize(page: Page) {
 return page.evaluate(() => ({
  width: Math.max(innerWidth, document.documentElement.scrollWidth, document.body.scrollWidth),
  height: Math.max(innerHeight, document.documentElement.scrollHeight, document.body.scrollHeight),
 }));
}

export interface Replay { page: Page; context: BrowserContext; signal: AbortSignal; warnings: Diagnostic[]; reproducible: boolean }
const MAX_REPLAY_CONTEXTS = 2;
const MAX_QUEUED_REPLAYS = 8;
const BROWSER_IDLE_MS = 60_000;
const REPLAY_TIMEOUT_MS = 15_000;

export async function launchChromium(): Promise<Browser> {
 const { chromium } = await import('@playwright/test');
 const executablePath = await findSystemChromium();
 if (executablePath) {
  try { return await chromium.launch({ headless: true, executablePath }); }
  catch { /* Fall back to the managed Chromium when an installed browser cannot launch. */ }
 }
 return chromium.launch({ headless: true });
}

export class ReplayBrowser {
 constructor(private readonly replayGrant?: (record: RenderRecord) => Promise<string>,
  private readonly launch: () => Promise<ReplayChromium> = launchReplayChromium,
  private readonly builds?: Pick<PreviewCache, 'use'>,
  private readonly prepareOutput?: (record: RenderRecord, signal: AbortSignal) => Promise<void>) {}
 private readonly budget = new WorkBudget(MAX_QUEUED_REPLAYS, MAX_REPLAY_CONTEXTS);
 private browser?: Promise<ReplayChromium>;
 private readonly shutdown = new AbortController();
 private shutdownTimer?: NodeJS.Timeout;
 private closePromise?: Promise<void>;
 private activeContexts = 0;
 private timer?: NodeJS.Timeout;
 private readonly retiring = new Set<Promise<void>>();

 private scheduleIdleClose(): void {
  clearTimeout(this.timer);
  if (this.shutdown.signal.aborted || this.activeContexts || !this.browser) return;
  this.timer = setTimeout(() => this.retireBrowser(), BROWSER_IDLE_MS);
  this.timer.unref();
 }

 private retireBrowser(browser = this.browser): void {
  if (!browser || browser !== this.browser) return;
  this.browser = undefined;
  const closing = browser.then(({ server }) => closeReplayChromium(server), () => undefined);
  this.retiring.add(closing);
  // A failed retirement cannot establish that the process exited.
  void closing.then(() => this.retiring.delete(closing), () => undefined);
 }

 private getBrowser(): Promise<ReplayChromium> {
  this.shutdown.signal.throwIfAborted();
  if (this.browser) return this.browser;
  // Concurrent replays share one replacement launch after the old process exits.
  const launch = Promise.all(this.retiring).then(() => {
   this.shutdown.signal.throwIfAborted();
   if (this.browser !== launch) throw new DesignError('capture_unavailable', 'Chromium launch was cancelled');
   return this.launch();
  }).then(managed => {
   managed.browser.once('disconnected', () => this.retireBrowser(launch));
   if (!managed.browser.isConnected()) this.retireBrowser(launch);
   return managed;
  }).catch((error: unknown) => {
   if (this.browser === launch) this.browser = undefined;
   if (error instanceof DesignError) throw error;
   throw new DesignError('capture_unavailable', 'Chromium could not start. Install the pinned Playwright Chromium browser.', { reason: error instanceof Error ? error.message.split('\n')[0] : 'unknown' });
  });
  this.browser = launch;
  return launch;
 }
 private async preparePage(record: RenderRecord & { previewUrl: string }, context: BrowserContext, signal: AbortSignal): Promise<Replay> {
  try {
   const page = await context.newPage();
   const entry = new URL(this.replayGrant ? await this.replayGrant(record) : record.previewUrl);
   signal.throwIfAborted();
   const renderPath = `/renders/${record.renderId}/`;
   const offset = entry.pathname.indexOf(renderPath);
   if (offset < 0) throw new DesignError('capture_unavailable', 'Preview identity is invalid');
   const allowedPath = entry.pathname.slice(0, offset + renderPath.length);
   const warnings: Diagnostic[] = record.diagnostics.filter((entry) => entry.code === 'scripted_replay_uncontrolled');
   await context.routeWebSocket('**/*', socket => socket.close());
   await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if ((url.origin === entry.origin && url.pathname.startsWith(allowedPath)) || ['data:', 'blob:'].includes(url.protocol)) await route.continue();
    else { warnings.push({ code: 'external_request_blocked', severity: 'warning', message: 'Replay blocked an external or control-origin request.' }); await route.abort(); }
   });
   page.on('response', (response) => { if (response.status() >= 400) warnings.push({ code: 'asset_unavailable', severity: 'warning', message: 'A preview asset request failed.' }); });
   page.on('pageerror', () => { warnings.push({ code: 'preview_script_error', severity: 'warning', message: 'Preview JavaScript reported an error; replay may be incomplete.' }); });
   await page.goto(entry.href, { waitUntil: 'load', timeout: 15000 });
   await page.waitForFunction(() => document.readyState === 'complete' && '__HELPRA_DESIGN_INSPECT__' in window, undefined, { timeout: 10000 });
   if (warnings.length || !await page.evaluate(() => '__HELPRA_SCENARIO_READY__' in window)) {
    await page.waitForLoadState('networkidle', { timeout: 15000 });
   }
   const readiness = await page.evaluate(async () => {
    const state = window as unknown as { __HELPRA_SCENARIO_READY__?: boolean | Promise<unknown> };
    const supplied = state.__HELPRA_SCENARIO_READY__ !== undefined;
    const readinessValue = state.__HELPRA_SCENARIO_READY__ instanceof Promise ? await Promise.race([state.__HELPRA_SCENARIO_READY__, new Promise((_, reject) => setTimeout(() => reject(new Error('Scenario timeout')), 5000))]) : state.__HELPRA_SCENARIO_READY__;
    await document.fonts.ready;
    const broken: string[] = [];
    await Promise.all(Array.from(document.images).map(async (image) => { try { await image.decode(); } catch { broken.push('image'); } }));
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    return { supplied, ready: readinessValue !== false, broken: broken.length, failedFonts: Array.from(document.fonts).filter((font) => font.status === 'error').length, animations: document.getAnimations().length };
   });
   if (!readiness.ready) throw new DesignError('capture_unavailable', 'Scenario reported it is not ready');
   if (readiness.failedFonts) warnings.push({ code: 'font_unavailable', severity: 'warning', message: 'One or more declared fonts failed to load or decode; capture uses fallback text.' });
   if (readiness.broken) warnings.push({ code: 'asset_unavailable', severity: 'warning', message: 'One or more image assets did not decode.' });
   if (!readiness.supplied) warnings.push({ code: 'scenario_readiness_unverified', severity: 'warning', message: 'Fonts and assets settled; application-specific async state has no explicit readiness signal.' });
   if (readiness.animations) warnings.push({ code: 'animation_replay_incomplete', severity: 'warning', message: 'Animations are disabled for capture; arbitrary scripted animation cannot be guaranteed reproducible.' });
   await page.addStyleTag({ content: '*,*::before,*::after{caret-color:transparent!important;scroll-behavior:auto!important;animation-play-state:paused!important;transition:none!important;}' });
   await page.mouse.move(-1, -1);
   return { page, context, signal, warnings, reproducible: readiness.supplied && readiness.ready && !readiness.broken && !readiness.failedFonts && !readiness.animations && warnings.length === 0 };
  } catch (error) {
   if (error instanceof DesignError) throw error;
   throw new DesignError('capture_unavailable', 'Preview did not reach a capturable state');
  }
 }
 async withReplay<T>(record: RenderRecord, scale: number, use: (replay: Replay) => Promise<T>, requestSignal?: AbortSignal): Promise<T> {
  const admission = requestSignal ? AbortSignal.any([this.shutdown.signal, requestSignal]) : this.shutdown.signal;
  const replay = () => this.budget.run(async () => {
   if (record.status !== 'ready' || !record.previewUrl) {
    const diagnostic = record.diagnostics.findLast((entry) => entry.severity === 'error');
    throw new DesignError('capture_unavailable', 'Capture requires a ready render at the requested revision', diagnostic && { reason: diagnostic.code });
   }
   const preview = { ...record, previewUrl: record.previewUrl };
   const deadline = new AbortController();
   const signal = AbortSignal.any([deadline.signal, admission]);
   const timeout = setTimeout(() => deadline.abort(new DesignError('capture_unavailable', 'Chromium replay deadline exceeded')), REPLAY_TIMEOUT_MS);
   clearTimeout(this.timer);
   this.activeContexts++;
   let acquiredBrowser: Promise<ReplayChromium> | undefined;
   let context: BrowserContext | undefined;
   try {
    await this.prepareOutput?.(record, signal);
    const launch = this.getBrowser();
    const { browser: instance } = await untilAborted(launch, signal);
    signal.throwIfAborted();
    acquiredBrowser = launch;
    const work = async () => {
     const created = await instance.newContext({ viewport: record.viewport, deviceScaleFactor: scale, serviceWorkers: 'block', reducedMotion: 'reduce' });
     if (signal.aborted) {
      void created.close().catch(() => undefined);
      signal.throwIfAborted();
     }
     context = created;
     const replay = await this.preparePage(preview, context, signal);
     signal.throwIfAborted();
     return use(replay);
    };
    return await untilAborted(work(), signal);
   } finally {
    clearTimeout(timeout);
    // A frozen Chromium connection must not retain a slot during cleanup.
    if (acquiredBrowser && (context ? !await closesPromptly(context.close()) : signal.aborted && !requestSignal?.aborted)) this.retireBrowser(acquiredBrowser);
    this.activeContexts--;
    this.scheduleIdleClose();
   }
  }, undefined, admission);
  return this.builds ? this.builds.use(record.renderId, replay) : replay();
 }
 async inspect(record: RenderRecord, scroll?: InspectDomInput['scroll'], signal?: AbortSignal): Promise<DomInspection> {
  return this.withReplay(record, 1, async replay => {
   if (scroll) await replay.page.evaluate(async ({ x, y }) => {
    window.scrollTo({ left: x, top: y, behavior: 'instant' });
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
   }, scroll);
   return await this.inspectPage(record, replay);
  }, signal);
 }
 async inspectPage(record: RenderRecord, replay: Replay): Promise<DomInspection> {
   const { raw, truncated } = await replay.page.evaluate((limit) => {
    const api = window as unknown as { __HELPRA_DESIGN_INSPECT__: () => unknown };
    return { raw: api.__HELPRA_DESIGN_INSPECT__(), truncated: document.body.querySelectorAll('*').length > limit };
   }, MAX_INSPECTED_NODES);
   const nodes = domNodeSchema.array().max(MAX_INSPECTED_NODES).parse(raw) as DomNode[];
   return { renderId: record.renderId, contentRevision: record.contentRevision, nodes, truncated, documentSize: await readDocumentSize(replay.page), warnings: [...replay.warnings, { code: 'mapping_incomplete', severity: 'warning', message: 'Only unique literal HTML/JSX IDs have exact source lines. Dynamic and shadow DOM mappings may be incomplete.' }] };
 }

 beginShutdown(): void {
  // The service still drains accepted requests and their durable writes. A single
  // cutoff also limits replays that were queued or had not reached Chromium yet.
  this.shutdownTimer ??= setTimeout(() => this.abortShutdown(), REPLAY_TIMEOUT_MS);
  this.shutdownTimer.unref();
 }

 private abortShutdown(): void {
  clearTimeout(this.shutdownTimer);
  this.shutdown.abort(new DesignError('service_unavailable', 'Renderer is closed'));
 }

 close(): Promise<void> {
  if (!this.closePromise) {
   this.abortShutdown();
   clearTimeout(this.timer);
   this.retireBrowser();
   this.closePromise = Promise.all(this.retiring).then(() => undefined);
  }
  return this.closePromise;
 }
}
