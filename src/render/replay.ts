import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { findSystemChromium } from './system-chromium.js';
import { DesignError, type Diagnostic } from '../contracts/common.js';
import { domNodeSchema, MAX_INSPECTED_NODES, type DomInspection, type DomNode, type InspectDomInput, type RenderRecord } from '../contracts/render.js';

export function readDocumentSize(page: Page) {
 return page.evaluate(() => ({
  width: Math.max(innerWidth, document.documentElement.scrollWidth, document.body.scrollWidth),
  height: Math.max(innerHeight, document.documentElement.scrollHeight, document.body.scrollHeight),
 }));
}

export interface Replay { page: Page; context: BrowserContext; warnings: Diagnostic[]; reproducible: boolean }
const BROWSER_IDLE_MS = 60_000;

export async function launchChromium(): Promise<Browser> {
 const executablePath = await findSystemChromium();
 if (executablePath) {
  try { return await chromium.launch({ headless: true, executablePath }); }
  catch { /* Fall back to the managed Chromium when an installed browser cannot launch. */ }
 }
 return chromium.launch({ headless: true });
}

export class ReplayBrowser {
 private browser?: Promise<Browser>;
 private closed = false;
 private activeContexts = 0;
 private timer?: NodeJS.Timeout;
 private readonly retiring = new Set<Promise<void>>();

 private scheduleIdleClose(): void {
  clearTimeout(this.timer);
  if (this.closed || this.activeContexts || !this.browser) return;
  this.timer = setTimeout(() => this.retireBrowser(), BROWSER_IDLE_MS);
  this.timer.unref();
 }

 private retireBrowser(): void {
  const browser = this.browser;
  if (!browser) return;
  this.browser = undefined;
  const closing = browser.then(instance => instance.close(), () => undefined);
  this.retiring.add(closing);
  void closing.then(() => this.retiring.delete(closing), () => this.retiring.delete(closing));
 }

 private getBrowser(): Promise<Browser> {
  if (this.closed) throw new DesignError('service_unavailable', 'Renderer is closed');
  this.browser ??= launchChromium().catch((error: unknown) => { this.browser = undefined; throw new DesignError('capture_unavailable', 'Chromium could not start. Install the pinned Playwright Chromium browser.', { reason: error instanceof Error ? error.message.split('\n')[0] : 'unknown' }); });
  return this.browser;
 }
 async open(record: RenderRecord, scale = 1): Promise<Replay> {
  if (record.status !== 'ready' || !record.previewUrl) {
   const diagnostic = record.diagnostics.findLast((entry) => entry.severity === 'error');
   throw new DesignError('capture_unavailable', 'Capture requires a ready render at the requested revision', diagnostic && { reason: diagnostic.code });
  }
  clearTimeout(this.timer);
  this.activeContexts++;
  let context: BrowserContext;
  try {
   context = await (await this.getBrowser()).newContext({ viewport: record.viewport, deviceScaleFactor: scale, serviceWorkers: 'block', reducedMotion: 'reduce' });
  } catch (error) {
   this.activeContexts--;
   this.scheduleIdleClose();
   throw error;
  }
  context.once('close', () => { this.activeContexts--; this.scheduleIdleClose(); });
  try {
   const page = await context.newPage();
   const origin = new URL(record.previewUrl).origin;
   const allowedPath = `/renders/${record.renderId}/`;
   const warnings: Diagnostic[] = record.diagnostics.filter((entry) => entry.code === 'scripted_replay_uncontrolled');
   await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if ((url.origin === origin && url.pathname.startsWith(allowedPath)) || ['data:', 'blob:'].includes(url.protocol)) await route.continue();
    else { warnings.push({ code: 'external_request_blocked', severity: 'warning', message: 'Replay blocked an external or control-origin request.' }); await route.abort(); }
   });
   page.on('response', (response) => { if (response.status() >= 400) warnings.push({ code: 'asset_unavailable', severity: 'warning', message: 'A preview asset request failed.' }); });
   page.on('pageerror', () => { warnings.push({ code: 'preview_script_error', severity: 'warning', message: 'Preview JavaScript reported an error; replay may be incomplete.' }); });
   await page.goto(record.previewUrl, { waitUntil: 'load', timeout: 15000 });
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
   return { page, context, warnings, reproducible: readiness.supplied && readiness.ready && !readiness.broken && !readiness.failedFonts && !readiness.animations && warnings.length === 0 };
  } catch (error) { await context.close(); if (error instanceof DesignError) throw error; throw new DesignError('capture_unavailable', 'Preview did not reach a capturable state'); }
 }
 async inspect(record: RenderRecord, scroll?: InspectDomInput['scroll']): Promise<DomInspection> {
  const replay = await this.open(record);
  try {
   if (scroll) await replay.page.evaluate(async ({ x, y }) => {
    window.scrollTo({ left: x, top: y, behavior: 'instant' });
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
   }, scroll);
   return await this.inspectPage(record, replay);
  } finally { await replay.context.close(); }
 }
 async inspectPage(record: RenderRecord, replay: Replay): Promise<DomInspection> {
   const { raw, truncated } = await replay.page.evaluate((limit) => {
    const api = window as unknown as { __HELPRA_DESIGN_INSPECT__: () => unknown };
    return { raw: api.__HELPRA_DESIGN_INSPECT__(), truncated: document.body.querySelectorAll('*').length > limit };
   }, MAX_INSPECTED_NODES);
   const nodes = domNodeSchema.array().max(MAX_INSPECTED_NODES).parse(raw) as DomNode[];
   return { renderId: record.renderId, contentRevision: record.contentRevision, nodes, truncated, documentSize: await readDocumentSize(replay.page), warnings: [...replay.warnings, { code: 'mapping_incomplete', severity: 'warning', message: 'Only unique literal HTML/JSX IDs have exact source lines. Dynamic and shadow DOM mappings may be incomplete.' }] };
 }

 async close(): Promise<void> {
  this.closed = true;
  clearTimeout(this.timer);
  this.retireBrowser();
  await Promise.all(this.retiring);
 }
}
