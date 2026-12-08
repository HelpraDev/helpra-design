import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect as ui } from '@playwright/test';
import { expect, test } from 'vitest';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { signIn } from '../fixtures/external-account-browser.js';
import { admin } from '../fixtures/external-network.js';
import { gate } from '../e2e/startup-splash-helpers.js';
import { ApiError } from '../../src/ui/ApiError.js';
import { SessionResources } from '../../src/ui/external/resource-cache.js';
import { listRecentsOutputSchema, type ListRecentsOutput } from '../../src/contracts/recents.js';
import { confirmCanvasVisit, mergeHomeRecents } from '../../src/ui/legacyRecents.js';

test('keeps a visit confirmed during the first read and still loads the rest of the history', async () => {
  const cache = new SessionResources();
  const key = 'home:recents';
  const stale = {
    kind: 'canvas', canvasId: 'old-canvas', workingCopyId: 'copy', projectId: 'project',
    canvasName: 'Old', projectName: 'Project', openedAt: '2026-01-01T00:00:00Z',
  } as const;
  const other = { kind: 'design_system', systemId: 'system', name: 'System', openedAt: stale.openedAt } as const;
  const fresh = { ...stale, canvasId: 'new-canvas', canvasName: 'New', openedAt: '2026-02-01T00:00:00Z' };
  let resolveRead!: (result: ListRecentsOutput) => void;
  const pending = new Promise<ListRecentsOutput>(resolve => { resolveRead = resolve; });
  const read = cache.refresh(key, () => pending);
  cache.update(key, listRecentsOutputSchema, current => confirmCanvasVisit(current, fresh), true);
  expect(cache.get(key)?.data).toEqual({ items: [fresh] });
  resolveRead({ items: [stale, other] });
  await read;
  expect(cache.get(key)?.data).toEqual({ items: [fresh, other] });
});

test('keeps the sole cached system on a retryable read and removes it on confirmed exclusion', async () => {
  const cache = new SessionResources();
  const key = 'home:recents';
  const data: ListRecentsOutput = {
    items: [{ kind: 'design_system', systemId: 'system', name: 'System', openedAt: '2026-01-01T00:00:00Z' }],
  };
  await cache.refresh(key, async () => data);
  const error = new ApiError('source_conflict', 'Could not read the recent location topology.', undefined, 409);
  await cache.refresh(key, async () => { throw error; });
  expect(cache.get(key)).toEqual({ data, failure: { error } });
  const rejected = { items: [], unavailableSystemIds: ['system'] };
  await cache.refresh(key, async () => rejected);
  expect(cache.get(key)?.data).toEqual(rejected);
});

test('keeps available legacy systems with empty or partial server history and excludes rejected systems', async () => {
  const cache = new SessionResources();
  const key = 'home:recents';
  const confirmed = { kind: 'design_system', systemId: 'confirmed', name: 'Current name', openedAt: '2026-01-01T00:00:00Z' } as const;
  const legacy = { kind: 'design_system', systemId: 'legacy', name: 'Unavailable', openedAt: '2026-01-02T00:00:00Z' } as const;
  const stored = [legacy, { ...confirmed, name: 'Old name', openedAt: legacy.openedAt }];
  const catalog = new Set(['confirmed', 'legacy']);
  const visible = (availableSystems: ReadonlySet<string>) => {
    const snapshot = listRecentsOutputSchema.safeParse(cache.get(key)?.data);
    return mergeHomeRecents(snapshot.data, stored, availableSystems);
  };

  expect(visible(catalog)).toEqual(stored);
  expect(visible(new Set(['confirmed']))).toEqual([stored[1]]);

  await cache.refresh(key, async () => ({ items: [confirmed] }));
  expect(visible(catalog)).toEqual([legacy, confirmed]);

  await cache.refresh(key, async () => ({ items: [] }));
  expect(visible(catalog)).toEqual(stored);
  expect(visible(new Set(['confirmed']))).toEqual([stored[1]]);

  await cache.refresh(key, async () => ({ items: [confirmed], unavailableSystemIds: ['legacy'] }));
  expect(visible(catalog)).toEqual([confirmed]);
});

test.each([
  { state: 'restored', firstReply: 'read' },
  { state: 'restored', firstReply: 'touch' },
  { state: 'unavailable', firstReply: 'read' },
  { state: 'unavailable', firstReply: 'touch' },
])('revalidates the External $state system when $firstReply replies first', async ({ state, firstReply }) => {
  const fixture = await externalEditorFixture({ tls: true });
  const allowWrite = gate(), written = gate(), allowTouchReply = gate();
  const readStarted = gate(), allowReadReply = gate();
  try {
    const { headers } = await fixture.session('admin');
    const fallback = ['First visit', 'Second visit', 'Third visit', 'Fourth visit'];
    const selected = 'Visited system';
    for (const name of [...fallback, selected]) {
      const { systemId } = await fixture.success('design_create_design_system', { name, preset: 'blank' }, headers);
      await fixture.success('design_touch_recent', { kind: 'design_system', systemId }, headers);
    }
    const initial = [selected, ...fallback.slice().reverse().slice(0, 3)];
    const backfilled = fallback.slice().reverse();
    const recent = await fixture.success('design_list_recents', { limit: 1 }, headers);
    const item = recent.items[0];
    if (item?.kind !== 'design_system') throw new Error('Expected the selected system at the start of Recents');
    const tokens = join(fixture.editor.workspace.designSystemRoot(item.systemId), 'tokens.json');
    const validTokens = await readFile(tokens, 'utf8');
    const browser = await fixture.launchBrowser();
    try {
      const page = await browser.newPage();
      await signIn(page, fixture.controlOrigin, admin.email, admin.password);
      const cards = page.locator('.recent-card-title');
      await ui(cards).toHaveText(initial);

      const touchPath = '**/design_touch_recent', readPath = '**/design_list_recents';
      await page.route(touchPath, async route => {
        const input = { kind: 'design_system', systemId: item.systemId };
        expect(route.request().postDataJSON()).toEqual(input);
        await allowWrite.pending;
        const data = await fixture.success('design_touch_recent', input, headers);
        written.release();
        await allowTouchReply.pending;
        await route.fulfill({ json: { ok: true, data } });
      });
      await page.route(readPath, async route => {
        const data = await fixture.success('design_list_recents', { limit: 4 }, headers);
        expect(data).toMatchObject({ unavailableSystemIds: [item.systemId] });
        readStarted.release();
        await allowReadReply.pending;
        await route.fulfill({ json: { ok: true, data } });
      }, { times: 1 });

      const touching = page.waitForRequest(touchPath, { timeout: 10_000 });
      await cards.first().click();
      await touching;
      if (state === 'unavailable') {
        allowWrite.release();
        await written.pending;
      }
      await writeFile(tokens, '{');
      await page.goBack();
      await readStarted.pending;
      if (firstReply === 'read') {
        allowReadReply.release();
        await ui(cards).toHaveText(backfilled);
      }
      if (state === 'restored') {
        await writeFile(tokens, validTokens);
        allowWrite.release();
        await written.pending;
      }
      const refreshed = page.waitForResponse(readPath, { timeout: 10_000 });
      allowTouchReply.release();
      await refreshed;
      allowReadReply.release();
      await page.unrouteAll({ behavior: 'wait' });
      await ui(cards).toHaveText(state === 'restored' ? initial : backfilled);
    } finally {
      allowWrite.release();
      allowTouchReply.release();
      allowReadReply.release();
      await browser.close();
    }
  } finally { await fixture.close(); }
});
