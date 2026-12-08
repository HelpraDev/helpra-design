import { rm } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type FrameLocator, type Locator, type Page, type Request } from '@playwright/test';
import { previewGrantExpired, previewLeaseInputSchema, previewLeasePath } from '../../src/contracts/preview-lease.js';
import { atomicProjectWrite } from '../../src/project/paths.js';
import { signIn } from '../fixtures/external-account-browser.js';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { admin } from '../fixtures/external-network.js';
import { previewTimeFixture } from '../fixtures/preview-time.js';
import { deferred } from '../render/preview-cache-fixture.js';

const board = 'artboard-landing-desktop';
const selector = 'article[data-artboard-id="artboard-landing-desktop"] [data-preview-layer="current"] iframe';

async function mountedPreview(fixture: ExternalEditorFixture, page: Page, frame: Locator) {
 const src = await frame.getAttribute('src');
 const mounted = src && /\/view\/([^/]+)\/renders\/(render-[0-9a-f-]+)\//.exec(src);
 if (!mounted || !src) throw new Error('Expected mounted external preview');
 const [, leaseId, renderId] = mounted;
 if (!leaseId || !renderId) throw new Error('Incomplete mounted external preview URL');
 const lease = () => page.waitForResponse(response => response.url() === fixture.controlOrigin + previewLeasePath &&
  response.request().method() === 'POST' && response.request().postDataJSON().leaseId === leaseId &&
  !response.request().postDataJSON().release);
 return { frame, src, renderId, lease };
}

async function openCanvas(fixture: ExternalEditorFixture, page: Page, beforeOpen?: () => Promise<void>) {
 for (const name of ['early', 'late', 'final']) {
  await atomicProjectWrite(fixture.a.rootPath, 'src/' + name + '.svg',
   '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><path d="M0 0h20v20z"/></svg>');
 }
 await atomicProjectWrite(fixture.a.rootPath, 'src/landing.html', `<!doctype html><title>Preview state</title>
   <style>.deferred{display:none;width:20px;height:20px}.deferred.shown{display:block}
     #early{background-image:url("./early.svg")}#late{background-image:url("./late.svg")}#final{background-image:url("./final.svg")}
     #details{margin-top:1800px}</style>
   <input id="start" aria-label="Draft"><a href="#details">Details</a>
   <div class="deferred" id="early"></div><div class="deferred" id="late"></div><div class="deferred" id="final"></div>
   <section id="details"><h2>Details section</h2><a href="#start">Back to top</a></section>`);
 await signIn(page, fixture.controlOrigin, admin.email, admin.password);
 await beforeOpen?.();
 await page.goto(fixture.controlOrigin + '/?workingCopyId=' + fixture.a.workingCopyId + '&artboardId=artboard-landing-desktop');
 const content = page.frameLocator(selector);
 await expect(content.getByLabel('Draft')).toBeVisible();
 return { ...await mountedPreview(fixture, page, page.locator(selector)), content };
}

async function commentOnRecoveredFrame(fixture: ExternalEditorFixture, page: Page, content: FrameLocator, renderId: string) {
 await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
 const target = await content.getByLabel('Draft').boundingBox();
 if (!target) throw new Error('Missing recovered comment target');
 await page.getByRole('button', { name: /^(Оставить комментарий|Leave comment)$/ }).click();
 await page.mouse.click(target.x + target.width / 2, target.y + target.height / 2);
 const composer = page.getByRole('region', { name: /^(Новый комментарий|New comment)$/ });
 await composer.getByRole('textbox').fill('Comment on the recovered preview');
 const submit = composer.getByRole('button', { name: /^(Сохранить|Save)$/ });
 await expect(submit).toBeEnabled();
 const saved = page.waitForResponse(response => response.url().endsWith('/design_create_comment'));
 await submit.click();
 const response = await saved;
 expect(response.status()).toBe(200);
 expect(response.request().postDataJSON()).toMatchObject({ observed: { renderId: renderId } });
 expect(await response.json()).toMatchObject({ ok: true, data: {
  observed: { renderId: renderId }, target: { kind: 'region', rect: {
   x: expect.any(Number), y: expect.any(Number), width: expect.any(Number), height: expect.any(Number),
  } },
 } });
 const { headers } = await fixture.session('admin');
 const { threads } = await fixture.success('design_list_comments', {
  workingCopyId: fixture.a.workingCopyId, waitForOriginals: false,
 }, headers);
 expect(threads).toContainEqual(expect.objectContaining({ thread: expect.objectContaining({
  observed: expect.objectContaining({ renderId: renderId }),
  messages: expect.arrayContaining([expect.objectContaining({ body: 'Comment on the recovered preview' })]),
 }) }));
}

async function heartbeat(page: Page, ...leases: Array<() => ReturnType<Page['waitForResponse']>>) {
 const responses = leases.map(lease => lease());
 await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
 for (const response of responses) expect((await response).status()).toBe(204);
}

async function revokeLease(page: Page, mounted: Awaited<ReturnType<typeof mountedPreview>>) {
 const renew = mounted.lease();
 await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
 const request = (await renew).request();
 const csrf = await request.headerValue('x-csrf-token');
 if (!csrf) throw new Error('Expected authenticated display request');
 const input = previewLeaseInputSchema.parse(request.postDataJSON());
 const status = await page.evaluate(async ({ csrf, input, route }) => (await fetch(route, {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
  body: JSON.stringify({ ...input, release: true }),
 })).status, { csrf, input, route: previewLeasePath });
 expect(status).toBe(204);
}

async function reveal(page: Page, document: FrameLocator, id: string) {
 const request = page.waitForResponse(response => response.url().includes('/view/') && response.url().endsWith('/' + id + '.svg'));
 await document.locator('#' + id).evaluate(element => element.classList.add('shown'));
 const asset = await request;
 expect(asset.status()).toBe(200);
 expect((await asset.request().allHeaders()).cookie).toBeUndefined();
}

async function verifyFragment(document: FrameLocator, value: string) {
 await document.getByRole('link', { name: 'Details', exact: true }).click();
 await expect.poll(() => document.locator('body').evaluate(() => ({ hash: location.hash, scrolled: scrollY > 0 })))
  .toEqual({ hash: '#details', scrolled: true });
 await expect(document.getByLabel('Draft')).toHaveValue(value);
}

async function openPlay(page: Page) {
 const artboard = page.locator('article[data-artboard-id="artboard-landing-desktop"]');
 await artboard.hover();
 await artboard.getByRole('button', { name: /Play artboard|Открыть макет в просмотре/ }).click();
 const play = page.getByTestId('fullscreen-play-overlay');
 const current = '.fullscreen-play-frame:not([inert]) [data-preview-layer="current"]:not([inert]) iframe';
 await expect(play).not.toHaveAttribute('data-pending', 'true');
 const frame = play.locator(current);
 const document = play.frameLocator(current);
 await expect(frame).toBeVisible();
 await expect(document.getByRole('link', { name: 'Details', exact: true })).toBeVisible();
 return {
  frame,
  document,
  async close() {
   await play.getByRole('button', { name: /Back to canvas|Назад к холсту/ }).click();
   await expect(play).toHaveCount(0);
  },
 };
}

test('preserves the canvas and fragment navigation through expired grants and fullscreen, and recovers missing output', async () => {
 const fixture = await externalEditorFixture({ tls: true });
 const browser = await fixture.launchBrowser();
 const page = await browser.newPage();
 const clock = previewTimeFixture();
 try {
  const { frame, src, content, lease, renderId } = await openCanvas(fixture, page);
  await content.getByLabel('Draft').fill('still typing');
  const earlyPlay = await openPlay(page);
  await earlyPlay.document.getByLabel('Draft').fill('fullscreen typing');
  const mountedPlay = await mountedPreview(fixture, page, earlyPlay.frame);
  await verifyFragment(earlyPlay.document, 'fullscreen typing');
  await earlyPlay.document.getByRole('link', { name: 'Back to top' }).click();
  await expect.poll(() => earlyPlay.document.locator('body').evaluate(() => location.hash)).toBe('#start');
  for (const seconds of [60, 120, 181]) {
   clock.advanceTo(seconds * 1000);
   await heartbeat(page, lease, mountedPlay.lease);
  }
  await verifyFragment(earlyPlay.document, 'fullscreen typing');
  await reveal(page, earlyPlay.document, 'early');
  await earlyPlay.close();
  const expiredUrl = new URL(src).pathname.replace(/\/view\/[^/]+/, '');
  const read = await fixture.raw(expiredUrl, {}, 'GET', undefined, true);
  expect(read.status).toBe(410);
  expect(JSON.parse(read.body)).toMatchObject({ error: { code: previewGrantExpired } });
  const latePlay = await openPlay(page);
  await latePlay.document.getByLabel('Draft').fill('new fullscreen');
  await verifyFragment(latePlay.document, 'new fullscreen');
  const lateMount = await mountedPreview(fixture, page, latePlay.frame);
  await revokeLease(page, lateMount);
  const expired = lateMount.lease();
  await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
  expect((await expired).status()).toBe(410);
  await expect(latePlay.frame).not.toHaveAttribute('src', lateMount.src);
  await expect(latePlay.document.getByLabel('Draft')).toHaveValue('');
  await latePlay.close();
  await expect(frame).toHaveAttribute('src', src);
  await expect(content.getByLabel('Draft')).toHaveValue('still typing');
  await reveal(page, content, 'late');

  // Only the fixture's disposable output is removed to simulate a missed build.
  await rm(path.join(fixture.stateDir, 'workspace', 'builds', renderId), { recursive: true });
  const missing = lease();
  await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
  expect(await (await missing).json()).toMatchObject({ error: { code: 'render_not_found' } });
  await expect(frame).not.toHaveAttribute('src', src);
  await expect(content.getByLabel('Draft')).toHaveValue('');
  const recovered = await mountedPreview(fixture, page, frame);
  expect(recovered.renderId).not.toBe(renderId);
  await commentOnRecoveredFrame(fixture, page, content, recovered.renderId);
 } finally {
  clock.restore();
  await browser.close();
  await fixture.close();
 }
});

test('rebinds the same iframe after 124s offline and 130s or 181s with a service restart', async () => {
 const fixture = await externalEditorFixture({ tls: true });
 const browser = await fixture.launchBrowser();
 const page = await browser.newPage();
 const clock = previewTimeFixture();
 try {
  const { frame, src, content, lease } = await openCanvas(fixture, page);
  await content.getByLabel('Draft').fill('persistent draft');
  await page.context().setOffline(true);
  clock.advanceTo(124_000);
  const failedHeartbeat = page.waitForEvent('requestfailed', request => request.url() === fixture.controlOrigin + previewLeasePath);
  await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
  await failedHeartbeat;
  const recovered = lease();
  await page.context().setOffline(false);
  expect((await recovered).status()).toBe(204);
  await expect(frame).toHaveAttribute('src', src);
  await expect(content.getByLabel('Draft')).toHaveValue('persistent draft');
  await reveal(page, content, 'early');

  for (const [offset, asset] of [[254_000, 'late'], [435_000, 'final']] as const) {
   clock.advanceTo(offset);
   await fixture.restart();
   await heartbeat(page, lease);
   await expect(frame).toHaveAttribute('src', src);
   await expect(content.getByLabel('Draft')).toHaveValue('persistent draft');
   await reveal(page, content, asset);
   for (const url of [new URL(src).pathname, new URL(src).pathname.replace(/\/view\/[^/]+/, '')]) {
    expect((await fixture.raw(url, {}, 'GET', undefined, true)).status).toBe(410);
   }
  }
 } finally {
  clock.restore();
  await browser.close();
  await fixture.close();
 }
});

test('refreshes Play alone after its first navigation fails', async () => {
 const fixture = await externalEditorFixture({ tls: true });
 const browser = await fixture.launchBrowser();
 const page = await browser.newPage();
 try {
  const canvas = await openCanvas(fixture, page);
  await canvas.content.getByLabel('Draft').fill('canvas draft survives');
  let failedUrl: string | undefined;
  let failedLease: string | undefined;
  await page.route(url => url.origin === fixture.previewOrigin && url.pathname.includes('/view/') &&
   url.pathname.includes('/renders/' + canvas.renderId + '/'), async route => {
   const { href, pathname } = new URL(route.request().url());
   if (failedUrl || href === canvas.src || !route.request().isNavigationRequest()) return route.continue();
   failedLease = /\/view\/([^/]+)\//.exec(pathname)?.[1];
   failedUrl = href;
   return route.abort('aborted');
  });
  const rejected = page.waitForResponse(response => {
   if (response.url() !== fixture.controlOrigin + previewLeasePath || response.request().method() !== 'POST') return false;
   const input = previewLeaseInputSchema.safeParse(response.request().postDataJSON());
   return input.success && input.data.leaseId === failedLease && input.data.navigationFailed === true && response.status() === 410;
  }, { timeout: 12_000 });
  const [play, rejectedLease] = await Promise.all([openPlay(page), rejected]);
  expect(rejectedLease.status()).toBe(410);
  expect(failedUrl).toBeTruthy();
  await expect(play.frame).not.toHaveAttribute('src', failedUrl ?? '');
  await verifyFragment(play.document, '');
  await play.close();
  await expect(canvas.frame).toHaveAttribute('src', canvas.src);
  await expect(canvas.content.getByLabel('Draft')).toHaveValue('canvas draft survives');
 } finally {
  await browser.close();
  await fixture.close();
 }
});

for (const withIntermediate of [false, true]) {
 test(withIntermediate ? 'recovers the visible canvas after an unrevealed intermediate render and a failed build' :
  'reveals an evicted canvas replacement while a newer revision is building and saves against the visible render', async () => {
  const fixture = await externalEditorFixture({ tls: true });
  const browser = await fixture.launchBrowser();
  const page = await browser.newPage();
  const finishBuild = deferred<void>();
  const loadRecovery = deferred<void>();
  const loadIntermediate = deferred<void>();
  try {
   const original = await openCanvas(fixture, page);
   const { headers } = await fixture.session('admin');
   const initial = await fixture.success('design_render', { workingCopyId: fixture.a.workingCopyId, artboardId: board }, headers);
   expect(original.renderId).toBe(initial.renderId);
   const isBoardBuild = (request: Request) => request.url().endsWith('/design_render') &&
    request.postDataJSON()?.artboardId === board;
   let intermediateRevision: string | undefined;
   let intermediateUrl: string | undefined;
   const isNewerBuild = (request: Request) => isBoardBuild(request) &&
    request.postDataJSON()?.contentRevision !== initial.contentRevision &&
    request.postDataJSON()?.contentRevision !== intermediateRevision;
   await page.route('**/design_render', async route => {
    if (withIntermediate && !intermediateRevision && isBoardBuild(route.request())) {
     const revision = route.request().postDataJSON()?.contentRevision;
     if (revision && revision !== initial.contentRevision) intermediateRevision = revision;
    }
    if (!isNewerBuild(route.request())) return route.continue();
    await finishBuild.promise;
    return route.fulfill({ status: 503, json: { ok: false, error: { code: 'service_unavailable', message: 'Fixture render failed' } } });
   });
   await page.route(url => url.origin === fixture.previewOrigin && url.pathname.includes('/view/'), async route => {
    if (route.request().isNavigationRequest() && !route.request().url().includes('/renders/' + original.renderId + '/')) {
     if (withIntermediate && !intermediateUrl) {
      intermediateUrl = route.request().url();
      await loadIntermediate.promise;
      return route.abort('aborted').catch(() => undefined);
     }
     await loadRecovery.promise;
    }
    return route.continue();
   });
   const staged = page.locator(selector.replace('current', 'staging'));
   if (withIntermediate) {
    await atomicProjectWrite(fixture.a.rootPath, 'src/landing.html', '<!doctype html><h1>Intermediate revision</h1>');
    await expect.poll(() => intermediateUrl).toBeTruthy();
    await expect(staged).toHaveAttribute('src', intermediateUrl ?? '');
    await expect(original.frame).toHaveAttribute('src', original.src);
   }
   const building = page.waitForRequest(isNewerBuild);
   await atomicProjectWrite(fixture.a.rootPath, 'src/landing.html', '<!doctype html><h1>Newer revision</h1>');
   await building;
   if (withIntermediate) {
    await expect(staged).toHaveCount(0);
    loadIntermediate.resolve();
   }
   await rm(path.join(fixture.stateDir, 'workspace', 'builds', original.renderId), { recursive: true });

   const rebuilt = page.waitForResponse(response => response.url().endsWith('/design_render') &&
    response.request().postDataJSON()?.artboardId === board &&
    response.request().postDataJSON()?.contentRevision === initial.contentRevision);
   const missing = original.lease();
   await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
   expect((await missing).status()).toBe(404);
   const replacement = await rebuilt;
   expect(replacement.status()).toBe(200);
   const payload = await replacement.json();
   expect(payload.data.renderId).not.toBe(original.renderId);
   const replacementPath = new RegExp('/renders/' + payload.data.renderId + '/');
   const finishNewest = async () => {
    const failed = page.waitForResponse(response => isNewerBuild(response.request()) && response.status() === 503);
    finishBuild.resolve();
    expect((await failed).status()).toBe(503);
   };
   if (withIntermediate) await finishNewest();
   await expect(staged).toHaveAttribute('src', replacementPath);
   await expect(original.frame).toHaveAttribute('src', original.src);
   loadRecovery.resolve();

   await expect(original.frame).toHaveAttribute('src', replacementPath);
   await expect(original.content.getByLabel('Draft')).toBeVisible();
   const mounted = await mountedPreview(fixture, page, original.frame);
   await reveal(page, original.content, 'early');
   await commentOnRecoveredFrame(fixture, page, original.content, mounted.renderId);

   if (!withIntermediate) await finishNewest();
   await expect(original.frame).toHaveAttribute('src', mounted.src);
   await reveal(page, original.content, 'final');
  } finally {
   loadIntermediate.resolve();
   loadRecovery.resolve();
   finishBuild.resolve();
   await browser.close();
   await fixture.close();
  }
 });
}

test('refreshes a canvas iframe after a failed navigation in each confirmed document cycle', async () => {
 const fixture = await externalEditorFixture({ tls: true });
 const browser = await fixture.launchBrowser();
 const page = await browser.newPage();
 try {
  let failedUrl: string | undefined;
  let abortNext = true;
  const navigationRejected = () => page.waitForResponse(response => {
   if (response.url() !== fixture.controlOrigin + previewLeasePath || response.request().method() !== 'POST') return false;
   const input = previewLeaseInputSchema.safeParse(response.request().postDataJSON());
   return input.success && Boolean(failedUrl?.includes('/view/' + input.data.leaseId + '/')) &&
    input.data.navigationFailed === true && response.status() === 410;
  }, { timeout: 15_000 });
  const [canvas, rejectedLease] = await Promise.all([openCanvas(fixture, page, async () => {
   const { headers } = await fixture.session('admin');
   const selected = await fixture.success('design_render', { workingCopyId: fixture.a.workingCopyId, artboardId: board }, headers);
   await page.route(url => url.origin === fixture.previewOrigin && url.pathname.includes('/view/') &&
    url.pathname.includes('/renders/' + selected.renderId + '/'), async route => {
    if (!abortNext || !route.request().isNavigationRequest()) return route.continue();
    abortNext = false;
    failedUrl = route.request().url();
    return route.abort('aborted');
   });
  }), navigationRejected()]);
  expect(rejectedLease.status()).toBe(410);
  expect(failedUrl).toBeTruthy();
  await expect(canvas.frame).not.toHaveAttribute('src', failedUrl ?? '');
  await reveal(page, canvas.content, 'early');
  await revokeLease(page, canvas);
  abortNext = true;
  const failedNavigation = page.waitForEvent('requestfailed', request =>
   request.isNavigationRequest() && request.url().includes('/renders/' + canvas.renderId + '/'));
  const retiredLease = canvas.lease();
  const rejectedAgain = navigationRejected();
  await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
  expect((await retiredLease).status()).toBe(410);
  const missed = await failedNavigation;
  await expect(canvas.frame).toHaveAttribute('src', missed.url());
  expect((await rejectedAgain).status()).toBe(410);
  await expect(canvas.frame).not.toHaveAttribute('src', missed.url());
  await expect(canvas.content.getByLabel('Draft')).toBeVisible();
  await reveal(page, canvas.content, 'late');
 } finally {
  await browser.close();
  await fixture.close();
 }
});

test('keeps the region capture through eviction recovery until the user releases the pointer', async () => {
 const fixture = await externalEditorFixture({ tls: true });
 const browser = await fixture.launchBrowser();
 const page = await browser.newPage();
 try {
  const original = await openCanvas(fixture, page);
  await expect(page.locator('.workspace')).not.toHaveAttribute('data-canvas-opening');
  await page.getByRole('button', { name: /^(Оставить комментарий|Leave comment)$/ }).click();
  const region = page.locator('article[data-artboard-id="' + board + '"] [data-preview-layer="current"] [data-comment-pick]');
  const rect = await region.boundingBox();
  if (!rect) throw new Error('Missing comment gesture surface');
  await page.mouse.move(rect.x + 24, rect.y + 40);
  await page.mouse.down();
  await page.mouse.move(rect.x + 110, rect.y + 100, { steps: 4 });
  const outline = region.locator('.region-rect');
  await expect(outline).toBeVisible();
  await rm(path.join(fixture.stateDir, 'workspace', 'builds', original.renderId), { recursive: true });
  const missing = original.lease();
  await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
  expect((await missing).status()).toBe(404);
  const staging = page.frameLocator(selector.replace('current', 'staging'));
  await expect(staging.getByLabel('Draft')).toBeAttached();
  await page.evaluate(() => new Promise<void>(done =>
   requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => done())))));
  await expect(original.frame).toHaveAttribute('src', original.src);
  await expect(outline).toBeVisible();
  await page.mouse.up();
  await expect(page.getByRole('region', { name: /^(Новый комментарий|New comment)$/ })).toBeVisible();
  await expect(original.frame).not.toHaveAttribute('src', original.src);
  await expect(original.content.getByLabel('Draft')).toBeVisible();
  await reveal(page, original.content, 'early');
 } finally {
  await browser.close();
  await fixture.close();
 }
});
