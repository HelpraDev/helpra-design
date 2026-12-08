import { channel } from 'node:diagnostics_channel';
import { readFile, writeFile } from 'node:fs/promises';
import { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { Page, Request } from '@playwright/test';
import { previewLeasePath } from '../../src/contracts/preview-lease.js';
import { createDemoProject } from '../../src/project/demo.js';
import { test, expect } from './fixture.js';
import { contextSchema } from './schemas.js';

test('eight same-origin tabs share HTTP/1.1 events and recover when the leader closes', async ({ design, context }, info) => {
  const secondRoot = join(design.root, 'second-project');
  await createDemoProject(secondRoot);
  const manifestPath = join(secondRoot, 'design.manifest.json');
  await writeFile(manifestPath, (await readFile(manifestPath, 'utf8'))
    .replace('project-helpra-demo', 'second-project').replace('Helpra Studio', 'Second Studio'));
  const second = await design.client.operation('design_open_project', { rootPath: secondRoot }, contextSchema);
  const port = Number(new URL(design.controlOrigin).port);
  const requests = channel('http.server.request.start');
  const active = new Set<ServerResponse>();
  let peak = 0;
  const versions = new Set<string>();
  const observe = (message: unknown) => {
    if (typeof message !== 'object' || !message || !('request' in message) || !('response' in message)) return;
    const { request, response } = message;
    if (!(request instanceof IncomingMessage) || !(response instanceof ServerResponse)) return;
    if (request.socket.localPort !== port || !request.url?.startsWith('/api/events?')) return;
    versions.add(request.httpVersion);
    active.add(response);
    peak = Math.max(peak, active.size);
    response.once('close', () => active.delete(response));
  };
  requests.subscribe(observe);
  try {
    const board = 'artboard-landing-desktop';
    const pages = await Promise.all(Array.from({ length: 8 }, () => context.newPage()));
    const opens = pages.map(() => 0);
    const canvasRequests: Request[] = [];
    const canvas = (page: Page) => page.locator(`[data-artboard-id="${board}"] .preview-host:not([inert]) iframe`).contentFrame();
    const copies = [design.workingCopyId, second.workingCopyId] as const;
    let latestCopies: string[] = [];
    for (const [index, page] of pages.entries()) {
      if (index !== 7) {
        page.on('request', request => {
          const target = new URL(request.url());
          if (target.origin === design.controlOrigin && target.pathname.startsWith('/api/')) canvasRequests.push(request);
        });
      }
      page.on('response', response => {
        const target = new URL(response.url());
        if (target.origin !== design.controlOrigin || target.pathname !== '/api/events' || !response.ok()) return;
        opens[index] = (opens[index] ?? 0) + 1;
        latestCopies = target.searchParams.getAll('workingCopyIds');
      });
    }
    await Promise.all(pages.map(async (page, index) => {
      const query = index === 7 ? '' : '?' + new URLSearchParams({ workingCopyId: index % 2 === 0 ? copies[0] : copies[1], artboardId: board });
      await page.goto(design.controlOrigin + '/' + query, { waitUntil: 'domcontentloaded' });
      if (index === 7) {
        await expect(page.getByText('Second Studio', { exact: true }).first()).toBeVisible();
      } else {
        await expect(canvas(page).getByText(/Good work starts/i)).toBeVisible();
      }
    }));
    await expect.poll(() => [...latestCopies].sort()).toEqual([...copies].sort());
    await expect.poll(() => active.size).toBe(1);
    const leaders = opens.flatMap((count, index) => count ? [index] : []);
    expect(leaders).toHaveLength(1);
    const leader = leaders[0];
    const follower = pages.find((_, index) => index % 2 === 1 && index !== 7 && index !== leader);
    const leaderPage = leader === undefined ? undefined : pages[leader];
    const otherCopy = pages[leader === 0 ? 2 : 0];
    const home = pages[7];
    if (!follower || !leaderPage || !otherCopy || !home) throw new Error('Missing test tabs');
    await home.reload({ waitUntil: 'domcontentloaded' });
    await expect(home.getByText('Second Studio', { exact: true }).first()).toBeVisible();
    await home.waitForTimeout(1000);
    const settled = canvasRequests.length;
    await home.waitForTimeout(32_000);
    const idleRequests = canvasRequests.slice(settled);
    const leaseRequests = idleRequests.filter(request =>
      request.method() === 'POST' && new URL(request.url()).pathname === previewLeasePath);
    expect(idleRequests).toHaveLength(leaseRequests.length);
    expect(new Set(leaseRequests.map(request => request.frame().page())).size).toBe(pages.length - 1);
    const leaseStatuses = await Promise.all(leaseRequests.map(async request => (await request.response())?.status()));
    expect([...new Set(leaseStatuses)]).toEqual([204]);

    const source = join(secondRoot, 'src/landing.html');
    await writeFile(source, (await readFile(source, 'utf8')).replace('Good work starts', 'Shared stream update'));
    await expect(canvas(follower).getByText(/Shared stream update/i)).toBeVisible();
    await expect(canvas(otherCopy).getByText(/Good work starts/i)).toBeVisible();

    const catchUp = follower.waitForResponse(response =>
      response.url() === design.controlOrigin + '/api/operations/design_get_context' && response.ok());
    await leaderPage.close();
    await expect.poll(() => opens.some((count, index) => index !== leader && count > 0)).toBe(true);
    await expect.poll(() => [...latestCopies].sort()).toEqual([...copies].sort());
    await expect.poll(() => active.size).toBe(1);
    await (await catchUp).finished();
    await writeFile(source, (await readFile(source, 'utf8')).replace('Shared stream update', 'Successor stream update'));
    await expect(canvas(follower).getByText(/Successor stream update/i)).toBeVisible();
    expect(peak).toBeLessThanOrEqual(2);
    expect([...versions]).toEqual(['1.1']);
    await info.attach('local-multitab-events.json', {
      body: JSON.stringify({ tabs: 8, http: [...versions], steady: active.size, peak, idleSeconds: 32,
        idleRequests: idleRequests.map(request => new URL(request.url()).pathname), transportOpensByTab: opens }),
      contentType: 'application/json',
    });
  } finally {
    requests.unsubscribe(observe);
  }
});
