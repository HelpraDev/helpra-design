import { previewTimeFixture } from '../fixtures/preview-time.js';
import { previewGrantExpired, previewLeasePath } from '../../src/contracts/preview-lease.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { atomicProjectWrite } from '../../src/project/paths.js';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { randomUUID } from 'node:crypto';
import { previewClockSample } from '../../src/service/external/preview-lease-clock.js';
import { secretDigest } from '../../src/service/external/sessions.js';

const board = 'artboard-landing-desktop';

describe('external preview grants', () => {
  let fx: ExternalEditorFixture;
  beforeAll(async () => { fx = await externalEditorFixture({ tls: true }); }, 30_000);
  afterAll(async () => { await fx?.close(); });

  it('rejects invalid mounted lease IDs without interrupting external store reads or writes', async () => {
    const user = await fx.session('admin');
    const workingCopyId = fx.a.workingCopyId;
    const record = await fx.success('design_render', { workingCopyId, artboardId: board }, user.headers);
    const route = new URL(record.previewUrl ?? '').pathname;
    const access = vi.spyOn(fx.store, 'access');
    try {
      for (const id of ['f47ac10b-58cc-11cf-a447-001122334455', '00000000-0000-0000-0000-000000000000', 'broken-id']) {
        expect((await fx.raw(route.replace(/(\/p\/[^/]+)/, `$1/view/${id}`), {}, 'GET', undefined, true)).status).toBe(410);
      }
      expect(access).not.toHaveBeenCalled();
    } finally { access.mockRestore(); }
    expect(await fx.store.readInstance()).toHaveProperty('instanceId');
    const leaseId = randomUUID();
    const mounted = route.replace(/(\/p\/[^/]+)/, `$1/view/${leaseId}`);
    expect((await fx.raw(previewLeasePath, user.headers, 'POST', {
      workingCopyId, renderId: record.renderId, displayKey: record.displayLeaseKey, grant: route.split('/')[2],
      leaseId, assets: true, release: false,
    })).status).toBe(204);
    expect((await fx.raw(mounted, {}, 'GET', undefined, true)).status).toBe(200);
  });

  it('serves only the selected render and assets and retires the grant when membership changes', async () => {
    const client = await fx.session('client');
    const admin = await fx.session('admin');
    const a = fx.a.workingCopyId, b = fx.b.workingCopyId;
    const first = await fx.success('design_render', { workingCopyId: a, artboardId: board }, client.headers);
    const peer = await fx.success('design_render', { workingCopyId: a, artboardId: board }, client.headers);
    const secret = await fx.success('design_render', { workingCopyId: b, artboardId: board }, admin.headers);
    expect(first).toMatchObject({ status: 'ready', previewUrl: expect.stringMatching(/\/p\/[\w-]{43}\/renders\//) });
    expect(peer.renderId).toBe(first.renderId);
    expect(peer.channelId).not.toBe(first.channelId);
    expect(peer.previewUrl).not.toBe(first.previewUrl);
    const route = new URL(first.previewUrl ?? '').pathname;
    const html = await fx.raw(route, {}, 'GET', undefined, true);
    expect(html.status).toBe(200);
    expect(html.body).toContain(first.channelId);
    expect(html.body).toContain('Good work starts');
    expect(html.headers['cache-control']).toBe('no-store');
    expect(html.headers['access-control-allow-origin']).toBe('null');
    expect(html.headers['content-security-policy']).toContain('sandbox allow-scripts');
    expect(html.headers['content-security-policy']).not.toContain('allow-same-origin');
    expect(html.headers['content-security-policy']).toContain("connect-src 'none'");
    const rawPath = route.replace(/^\/p\/[^/]+/, '');
    expect((await fx.raw(rawPath, {}, 'GET', undefined, true)).status).toBe(404);
    expect((await fx.raw(route.replace(first.renderId, secret.renderId), {}, 'GET', undefined, true)).status).toBe(404);
    expect((await fx.raw(route.replace(/[^/]+$/, 'design.sqlite'), {}, 'GET', undefined, true)).status).toBe(404);
    expect((await fx.raw(route, { 'Sec-Fetch-Dest': 'serviceworker' }, 'GET', undefined, true)).status).toBe(404);
    expect((await fx.raw(route, client.headers)).status).toBe(404);
    const expiresAt = Date.parse(first.previewExpiresAt ?? '');
    expect(expiresAt - Date.now()).toBeGreaterThan(0);
    expect(expiresAt - Date.now()).toBeLessThanOrEqual(180_000);
    const read = { workingCopyId: a, renderId: secret.renderId, artboardId: board, view: 'full' };
    expect((await fx.op('design_inspect', read, client.headers)).status).toBe(404);
    const inspected = await fx.success('design_inspect', { ...read, renderId: first.renderId }, client.headers);
    expect(inspected.dom?.nodes.some(node => node.nodeId === 'hero-title')).toBe(true);
    await fx.store.access({ action: 'setMembership', projectKey: fx.a.projectKey,
      userId: fx.memberIds.client, expectedVersion: 1, overrideRole: 'developer' });
    expect((await fx.raw(route, {}, 'GET', undefined, true)).status).toBe(404);
    expect((await fx.raw(new URL(peer.previewUrl ?? '').pathname, {}, 'GET', undefined, true)).status).toBe(404);
    expect((await fx.raw(previewLeasePath, client.headers, 'POST', {
      workingCopyId: a, renderId: first.renderId, displayKey: first.displayLeaseKey,
      leaseId: '00000000-0000-4000-8000-000000000001', release: false,
    })).status).toBe(404);
    const permitted = await fx.success('design_render', { workingCopyId: a, artboardId: board }, client.headers);
    expect((await fx.raw(new URL(permitted.previewUrl ?? '').pathname, {}, 'GET', undefined, true)).status).toBe(200);
    await fx.store.revokeSession({ digest: client.digest, now: Date.now() });
    expect((await fx.raw(new URL(permitted.previewUrl ?? '').pathname, {}, 'GET', undefined, true)).status).toBe(404);
  }, 40_000);

  it("limits late assets to their original active session, render and ACL", async () => {
    const first = await fx.session("admin"), other = await fx.session("admin");
    const workingCopyId = fx.a.workingCopyId;
    await atomicProjectWrite(fx.a.rootPath, "src/late.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>");
    await atomicProjectWrite(fx.a.rootPath, "src/landing.html", `<!doctype html><style>div{background-image:url("./late.svg")}</style><div>test</div>`);
    const record = await fx.success("design_render", { workingCopyId, artboardId: board }, first.headers);
    const canonical = new URL(record.previewUrl ?? "").pathname;
    const grant = canonical.split("/")[2];
    const input = { workingCopyId, renderId: record.renderId, displayKey: record.displayLeaseKey, grant,
      leaseId: "00000000-0000-4000-8000-000000000002", assets: true, release: false };
    expect((await fx.raw(previewLeasePath, other.headers, "POST", input)).status).toBe(404);
    expect((await fx.raw(previewLeasePath, first.headers, "POST", input)).status).toBe(204);
    const scoped = canonical.replace(/(\/p\/[^/]+)/, `$1/view/${input.leaseId}`);
    const asset = scoped.replace(/[^/]+$/, "late.svg");
    expect((await fx.raw(asset, {}, "GET", undefined, true)).status).toBe(410);
    expect((await fx.raw(scoped, {}, "GET", undefined, true)).status).toBe(200);
    expect((await fx.raw(scoped, {}, "GET", undefined, true)).status).toBe(410);
    await fx.restart();
    expect((await fx.raw(previewLeasePath, first.headers, "POST", input)).status).toBe(204);
    expect((await fx.raw(asset, {}, "GET", undefined, true)).status).toBe(200);
    const clock = previewTimeFixture();
    try {
      for (const step of [60_000, 120_000]) {
        clock.advanceTo(step);
        expect((await fx.raw(previewLeasePath, first.headers, "POST", input)).status).toBe(204);
      }
      clock.advanceTo(181_000);
      await fx.restart();
      expect((await fx.raw(previewLeasePath, first.headers, "POST", input)).status).toBe(204);
      expect((await fx.raw(canonical, {}, "GET", undefined, true)).status).toBe(410);
      expect((await fx.raw(scoped, {}, "GET", undefined, true)).status).toBe(410);
      expect((await fx.raw(asset, { "Sec-Fetch-Dest": "document" }, "GET", undefined, true)).status).toBe(410);
      expect((await fx.raw(asset, {}, "GET", undefined, true)).status).toBe(200);
      expect((await fx.raw(previewLeasePath, first.headers, "POST", { workingCopyId, renderId: record.renderId,
        displayKey: record.displayLeaseKey, leaseId: input.leaseId, release: true })).status).toBe(204);
      expect((await fx.raw(asset, {}, "GET", undefined, true)).status).toBe(410);
      expect((await fx.raw(previewLeasePath, first.headers, "POST", input)).status).toBe(410);
    } finally { clock.restore(); }
    const replacement = await fx.success("design_render", { workingCopyId, artboardId: board }, first.headers);
    const replacementPath = new URL(replacement.previewUrl ?? "").pathname;
    const second = { ...input, grant: replacementPath.split("/")[2], displayKey: replacement.displayLeaseKey,
      leaseId: "00000000-0000-4000-8000-000000000003" };
    const secondPath = replacementPath.replace(/(\/p\/[^/]+)/, `$1/view/${second.leaseId}`);
    expect((await fx.raw(previewLeasePath, first.headers, "POST", second)).status).toBe(204);
    expect((await fx.raw(secondPath, {}, "GET", undefined, true)).status).toBe(200);
    await fx.store.revokeSession({ digest: first.digest, now: Date.now() });
    expect((await fx.raw(secondPath.replace(/[^/]+$/, "late.svg"), {}, "GET", undefined, true)).status).toBe(410);
    const fresh = await fx.success("design_render", { workingCopyId, artboardId: board }, other.headers);
    const freshPath = new URL(fresh.previewUrl ?? "").pathname;
    const third = { ...second, grant: freshPath.split("/")[2], renderId: fresh.renderId, displayKey: fresh.displayLeaseKey,
      leaseId: "00000000-0000-4000-8000-000000000004" };
    expect((await fx.raw(previewLeasePath, other.headers, "POST", third)).status).toBe(204);
    const thirdPath = freshPath.replace(/(\/p\/[^/]+)/, `$1/view/${third.leaseId}`);
    expect((await fx.raw(thirdPath, {}, "GET", undefined, true)).status).toBe(200);
    const thirdAsset = thirdPath.replace(/[^/]+$/, "late.svg");
    expect((await fx.raw(thirdAsset, {}, "GET", undefined, true)).status).toBe(200);
    expect(await fx.store.access({ action: 'setMembership', projectKey: fx.a.projectKey,
      userId: fx.memberIds.client, expectedVersion: 2, overrideRole: 'client' })).toMatchObject({ version: 3 });
    expect((await fx.raw(thirdAsset, {}, "GET", undefined, true)).status).toBe(410);
  });

  it.each([false, true])('recovers one opened lease after a long pause and keeps expired assets closed across a clock rollback (restart: %s)', async restart => {
    const user = await fx.session('admin');
    const { workingCopyId, rootPath } = fx.a;
    await atomicProjectWrite(rootPath, 'src/deferred.svg', '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    await atomicProjectWrite(rootPath, 'src/landing.html', '<style>div{background-image:url("./deferred.svg")}</style><div>test</div>');
    const record = await fx.success('design_render', { workingCopyId, artboardId: board }, user.headers);
    const canonical = new URL(record.previewUrl ?? '').pathname;
    const leaseId = randomUUID();
    const mounted = canonical.replace(/(\/p\/[^/]+)/, `$1/view/${leaseId}`);
    const asset = mounted.replace(/[^/]+$/, 'deferred.svg');
    const read = (url: string) => fx.raw(url, {}, 'GET', undefined, true);
    const input = { workingCopyId, renderId: record.renderId, displayKey: record.displayLeaseKey,
      grant: canonical.split('/')[2], leaseId, assets: true, release: false };
    const renew = () => fx.raw(previewLeasePath, user.headers, 'POST', input);
    expect((await renew()).status).toBe(204);
    expect((await read(mounted)).status).toBe(200);
    expect((await read(asset)).status).toBe(200);
    const clock = previewTimeFixture();
    clock.advanceTo(restart ? 181_000 : 124_000);
    try {
      expect((await read(asset)).status).toBe(410);
      if (restart) await fx.restart();
      expect((await renew()).status).toBe(204);
      expect((await read(asset)).status).toBe(200);
      expect((await read(mounted)).status).toBe(410);
      if (restart) expect((await read(canonical)).status).toBe(410);

      clock.advanceTo(330_000);
      expect((await read(asset)).status).toBe(410);
      clock.shiftWall(-130_000);
      if (restart) await fx.restart();
      expect((await read(asset)).status).toBe(410);
      expect((await renew()).status).toBe(410);
    } finally { clock.restore(); }
  });

  it.each([false, true])('retires unopened leases and document grants permanently (restart: %s)', async restart => {
    const user = await fx.session('admin');
    const { workingCopyId } = fx.a;
    const record = await fx.success('design_render', { workingCopyId, artboardId: board }, user.headers);
    const canonical = new URL(record.previewUrl ?? '').pathname;
    const leaseId = randomUUID();
    const mounted = canonical.replace(/(\/p\/[^/]+)/, `$1/view/${leaseId}`);
    const read = (url: string) => fx.raw(url, {}, 'GET', undefined, true);
    const renew = () => fx.raw(previewLeasePath, user.headers, 'POST', { workingCopyId, renderId: record.renderId,
      displayKey: record.displayLeaseKey, grant: canonical.split('/')[2], leaseId, assets: true, release: false });
    const clock = previewTimeFixture();
    try {
      for (const time of [0, 60_000, 120_000]) {
        clock.advanceTo(time);
        expect((await renew()).status).toBe(204);
      }
      clock.advanceTo(181_000);
      expect((await renew()).status).toBe(410);
      const expired = await read(canonical);
      expect(expired.status).toBe(410);
      expect(JSON.parse(expired.body)).toMatchObject({ error: { code: previewGrantExpired } });
      clock.shiftWall(-160_000);
      if (restart) await fx.restart();
      expect((await read(canonical)).status).toBe(410);
      expect((await read(mounted)).status).toBe(410);
      expect((await renew()).status).toBe(410);
      clock.advanceTo(790_000);
      await fx.success('design_render', { workingCopyId, artboardId: board }, user.headers);
      expect(await fx.store.access({ action: 'readPreviewGrant', digest: secretDigest(canonical.split('/')[2] ?? ''),
        clock: previewClockSample() })).toBeNull();
      clock.shiftWall(-650_000);
      expect((await read(canonical)).status).toBe(410);
    } finally { clock.restore(); }
  });

  it('retires the affected unopened lease when its session reports a failed document navigation', async () => {
    const user = await fx.session('admin');
    const { workingCopyId } = fx.a;
    const record = await fx.success('design_render', { workingCopyId, artboardId: board }, user.headers);
    const path = new URL(record.previewUrl ?? '').pathname;
    const initial = { workingCopyId, renderId: record.renderId, displayKey: record.displayLeaseKey,
      grant: path.split('/')[2], leaseId: randomUUID(), assets: true, release: false };
    const mount = (id: string) => path.replace(/(\/p\/[^/]+)/, `$1/view/${id}`);
    const renew = (input = initial) => fx.raw(previewLeasePath, user.headers, 'POST', input);
    expect((await renew()).status).toBe(204);
    const failure = await fx.raw(previewLeasePath, user.headers, 'POST', { ...initial, navigationFailed: true });
    expect(failure.status).toBe(410);
    expect(JSON.parse(failure.body)).toMatchObject({ error: { code: previewGrantExpired } });
    expect((await renew()).status).toBe(410);
    expect((await fx.raw(mount(initial.leaseId), {}, 'GET', undefined, true)).status).toBe(410);
    const second = { ...initial, leaseId: randomUUID() };
    expect((await renew(second)).status).toBe(204);
    expect((await fx.raw(mount(second.leaseId), {}, 'GET', undefined, true)).status).toBe(200);
  });

  it('allows a system preview and its runtime without opening sibling preview documents', async () => {
    const admin = await fx.session('admin');
    const developer = await fx.session('developer');
    const { systemId } = await fx.success('design_create_design_system', { name: 'Preview fixture' }, admin.headers);
    const { rootPath } = await fx.editor.workspace.resolveRegisteredDesignSystem(systemId);
    const selected = 'components/Selected/preview.html';
    const other = 'components/Other/preview.html';
    for (const [file, bytes] of [
      ['manifest.json', '{"libraries":[]}'],
      ['components/bundle.css', '.preview { color: black; }'],
      ['components/bundle.js', 'document.documentElement.dataset.runtime = "loaded";'],
      [selected, '<!doctype html><html><head></head><body><p class="preview">Selected component</p></body></html>'],
      [other, '<!doctype html><html><head></head><body>Other component</body></html>'],
    ] as const) await atomicProjectWrite(rootPath, file, bytes);
    const result = await fx.success('design_browse_design_system', {
      systemId, browser: { kind: 'preview', previewId: selected, theme: 'light' },
    }, developer.headers);
    if (result.browser.kind !== 'preview') throw new Error('Expected saved system preview');
    const route = new URL(result.browser.preview.url).pathname;
    const html = await fx.raw(route, {}, 'GET', undefined, true);
    expect(html.status).toBe(200);
    expect(html.body).toContain('Selected component');
    expect(html.headers['content-security-policy']).toContain('sandbox allow-scripts');
    expect((await fx.raw(route.replace(selected, 'components/bundle.js'), {}, 'GET', undefined, true)).status).toBe(200);
    expect((await fx.raw(route.replace(selected, other), {}, 'GET', undefined, true)).status).toBe(404);
    expect((await fx.raw(route.replace(/^\/p\/[^/]+/, ''), {}, 'GET', undefined, true)).status).toBe(404);
    await fx.store.revokeSession({ digest: developer.digest, now: Date.now() });
    expect((await fx.raw(route, {}, 'GET', undefined, true)).status).toBe(404);
  });
});
