import { nextGitEventSequence } from '../../src/service/editor-event-writer.js';
import { ResourceOwners } from '../../src/service/external/resource-owner.js';
import { rename } from 'node:fs/promises';
import { get, ServerResponse, type IncomingMessage } from 'node:http';
import { expect, test, vi } from 'vitest';
import { editorEventFrameLimit, externalEditorEventSchema, gitSnapshotFrameSchema, type ExternalEditorEvent, type GitStatusEvent } from '../../src/contracts/external-editor-events.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { controlHost } from '../fixtures/external-network.js';

test('multiplexed editor streams authorize and revoke each copy independently', async () => {
  const fixture = await externalEditorFixture();
  const limitedController = new AbortController();
  const designerController = new AbortController();
  const { a, b } = fixture;
  const params = new URLSearchParams([['workingCopyIds', a.workingCopyId], ['workingCopyIds', b.workingCopyId]]);
  const path = '/api/events?' + params;
  const open = async (headers: Record<string, string>, signal: AbortSignal) => {
    const events: ExternalEditorEvent[] = [];
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      get({ hostname: '127.0.0.1', port: fixture.controlPort, path, headers: { ...headers, Host: controlHost }, signal }, resolve)
        .on('error', reject);
    });
    expect(response.statusCode).toBe(200);
    let pending = '';
    response.setEncoding('utf8').on('data', (chunk: string) => {
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines.filter(line => line.startsWith('data: '))) {
        events.push(externalEditorEventSchema.parse(JSON.parse(line.slice(6))));
      }
    });
    return { response, events };
  };
  const visibleCopies = (events: ExternalEditorEvent[]) => events.flatMap(event =>
    event.type === 'external-state' && event.project ? [event.project.access.workingCopyId] : []);
  try {
    expect((await fixture.raw(path)).status).toBe(401);
    const developer = await fixture.session('developer');
    const limited = await open(developer.headers, limitedController.signal);
    await expect.poll(() => limited.events).toContainEqual({ type: 'project-unavailable', workingCopyId: b.workingCopyId });
    expect(visibleCopies(limited.events)).toEqual([a.workingCopyId]);
    await expect.poll(() => limited.events.filter(event => event.type === 'git-sync-snapshot-frame')).toMatchObject([
      { type: 'git-sync-snapshot-frame', statuses: [], index: 0, count: 1 },
    ]);
    const state = limited.events.find(event => event.type === 'external-state' && event.project?.access.workingCopyId === a.workingCopyId);
    expect(state).toMatchObject({ type: 'external-state' });
    if (state?.type === 'external-state') expect(state.project).not.toHaveProperty('git');

    const designer = await fixture.session('designer');
    const both = await open(designer.headers, designerController.signal);
    await expect.poll(() => visibleCopies(both.events)).toEqual([a.workingCopyId, b.workingCopyId]);
    await expect.poll(() => both.events.filter(event => event.type === 'git-sync-snapshot-frame')).toHaveLength(1);
    const admin = await fixture.session('admin');
    const remove = await fixture.raw(`/api/external/admin/projects/${b.projectKey}/members/${fixture.memberIds.designer}`,
      { ...admin.headers, 'If-Match': '"1"' }, 'DELETE');
    expect(remove.status).toBe(200);
    await expect.poll(() => both.events).toContainEqual({ type: 'project-unavailable', workingCopyId: b.workingCopyId });
    const approval = await fixture.success('design_get_artboard_workflow', { workingCopyId: a.workingCopyId }, designer.headers);
    await fixture.success('design_set_artboard_workflow', {
      workingCopyId: a.workingCopyId, artboardIds: ['artboard-landing-desktop'], operationId: 'multiplex-test',
      statusId: 'approved', expectedRevision: approval.contentRevision, expectedReviewRevision: approval.reviewRevision,
      expectedWorkflowVersion: approval.workflowVersion,
    }, designer.headers);
    await expect.poll(() => visibleCopies(both.events).slice(2)).toEqual([a.workingCopyId]);
    expect(both.response.destroyed).toBe(false);
    await fixture.store.revokeSession({ digest: designer.digest, now: Date.now() });
    await expect.poll(() => both.events.at(-1), { timeout: 5000 }).toEqual({ type: 'session-ended' });
    await expect.poll(() => both.response.complete).toBe(true);
  } finally {
    limitedController.abort();
    designerController.abort();
    await fixture.close();
  }
});

function mockCatalog(fixture: Awaited<ReturnType<typeof externalEditorFixture>>, statuses: GitStatusEvent[], realSystem?: string) {
  const workspace = fixture.editor.workspace;
  const list = workspace.listDesignSystems.bind(workspace);
  return vi.spyOn(workspace, 'listDesignSystems').mockImplementation(async (...args) => [
    ...await list(...args),
    ...statuses.filter(row => row.target === 'system' && row.targetId !== realSystem).map(({ targetId }) => ({
      systemId: targetId, name: targetId, rootPath: workspace.workspaceRoot, available: true, lastOpenedAt: new Date(0).toISOString(), connectedProjects: [],
    })),
  ]);
}

test('streams a large Git catalog through backpressure and resends the complete snapshot on reconnect', async () => {
  const fixture = await externalEditorFixture();
  const admin = await fixture.session('admin');
  const statuses: GitStatusEvent[] = Array.from({ length: 850 }, (_, index) => ({
    type: 'git-sync-state', target: 'system', targetId: 'catalog-system-' + index,
    view: { status: 'synced', version: 1, lastErrorCode: null, lastSyncedAt: 1, lastCheckedAt: 1 },
  }));
  const catalog = mockCatalog(fixture, statuses);
  const status = vi.spyOn(fixture.editor.git, 'statusSnapshot').mockImplementation(async () => ({ seq: nextGitEventSequence(), statuses }));
  const rawWrite = ServerResponse.prototype.write;
  let drained = 0;
  const writes = vi.spyOn(ServerResponse.prototype, 'write').mockImplementation(function (this: ServerResponse, ...args) {
    const ready = rawWrite.apply(this, args);
    if (!ready && typeof args[0] === 'string' && args[0].includes('git-sync-snapshot-frame')) drained++;
    return ready;
  });
  async function capture() {
    const controller = new AbortController();
    try {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        get({ hostname: '127.0.0.1', port: fixture.controlPort, path: '/api/events',
          headers: { ...admin.headers, Host: controlHost }, signal: controller.signal }, resolve).on('error', reject);
      });
      expect(response.statusCode).toBe(200);
      return await new Promise<ReturnType<typeof gitSnapshotFrameSchema.parse>[]>((resolve, reject) => {
        const frames: ReturnType<typeof gitSnapshotFrameSchema.parse>[] = [];
        let pending = '';
        response.setEncoding('utf8').on('data', (chunk: string) => {
          try {
            pending += chunk;
            const lines = pending.split('\n\n');
            pending = lines.pop() ?? '';
            for (const line of lines) {
              if (!line.startsWith('data: ') || !line.includes('git-sync-snapshot-frame')) continue;
              expect(Buffer.byteLength(line + '\n\n')).toBeLessThan(editorEventFrameLimit);
              frames.push(gitSnapshotFrameSchema.parse(JSON.parse(line.slice(6))));
            }
            if (frames[0]?.count === frames.length) resolve(frames);
          } catch (error) { reject(error); }
        }).on('error', reject).on('end', () => reject(new Error('Stream closed before its snapshot completed')));
      });
    } finally { controller.abort(); }
  }
  try {
    for (const status of statuses) {
      expect(await fixture.store.access({ action: 'registerSystem', systemId: status.targetId, userId: fixture.memberIds.admin })).toBe(true);
    }
    const first = await capture();
    const second = await capture();
    expect(first.length).toBeGreaterThan(1);
    expect(first.flatMap(frame => frame.statuses)).toHaveLength(statuses.length);
    expect(second.flatMap(frame => frame.statuses)).toEqual(first.flatMap(frame => frame.statuses));
    expect(second[0]?.seq ?? 0).toBeGreaterThan(first[0]?.seq ?? 0);
    expect(drained).toBeGreaterThan(0);
  } finally { catalog.mockRestore(); writes.mockRestore(); status.mockRestore(); await fixture.close(); }
}, 30_000);

async function openGitEvents(fixture: Awaited<ReturnType<typeof externalEditorFixture>>, headers: Record<string, string>) {
  const stop = new AbortController();
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get({ hostname: '127.0.0.1', port: fixture.controlPort, path: '/api/events',
      headers: { ...headers, Host: controlHost }, signal: stop.signal }, resolve).on('error', reject);
  });
  const events: ExternalEditorEvent[] = [];
  let buffered = '';
  response.setEncoding('utf8').on('data', (chunk: string) => {
    buffered += chunk;
    const lines = buffered.split('\n\n');
    buffered = lines.pop() ?? '';
    for (const line of lines) if (line.startsWith('data: ')) events.push(externalEditorEventSchema.parse(JSON.parse(line.slice(6))));
  }).on('error', () => undefined);
  return { response, events, close: () => stop.abort() };
}

test('ends a stream whose initial status read failed and sends a fresh snapshot on reconnect', async () => {
  const fixture = await externalEditorFixture();
  const { headers } = await fixture.session('admin');
  const fault = vi.spyOn(fixture.editor.git, 'statusSnapshot').mockRejectedValueOnce(new Error('temporary store failure'));
  const first = await openGitEvents(fixture, headers);
  try {
    await expect.poll(() => first.response.complete).toBe(true);
    expect(first.events.some(event => event.type === 'git-sync-snapshot-frame')).toBe(false);
    const retry = await openGitEvents(fixture, headers);
    try { await expect.poll(() => retry.events.some(event => event.type === 'git-sync-snapshot-frame')).toBe(true); }
    finally { retry.close(); }
  } finally { first.close(); fault.mockRestore(); await fixture.close(); }
});

test('a delayed project status response keeps an older watermark than a newer snapshot', async () => {
  const fixture = await externalEditorFixture();
  const { headers } = await fixture.session('admin');
  const git = fixture.editor.git;
  const store = fixture.store;
  const delivered = vi.fn();
  const stop = git.onChange(delivered);
  const original = store.integration.bind(store);
  let release = () => {};
  let read = () => {};
  const ready = new Promise<void>(resolve => { read = resolve; });
  const stalled = new Promise<void>(resolve => { release = resolve; });
  const hold = vi.spyOn(store, 'integration').mockImplementation(async (input, ...rest) => {
    const result = await original(input, ...rest);
    if (input.action === 'readAutoSyncStatus') { read(); await stalled; }
    return result;
  });
  const destination = vi.spyOn(store, 'gitSync');
  const pending = git.publishStatus('project', fixture.a.projectKey);
  try {
    await ready;
    const connection = await openGitEvents(fixture, headers);
    try {
      await expect.poll(() => connection.events.some(event => event.type === 'git-sync-snapshot-frame')).toBe(true);
      const snapshot = connection.events.find(event => event.type === 'git-sync-snapshot-frame');
      release();
      await pending;
      expect(delivered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        type: 'git-sync-state', targetId: fixture.a.projectKey, copyId: fixture.a.workingCopyId,
      }));
      expect(delivered.mock.calls[0]?.[0].seq).toBeLessThan(snapshot?.seq ?? 0);
      expect(destination.mock.calls.some(([action]) => action.action === 'readDestination')).toBe(false);
    } finally { connection.close(); }
  } finally { release(); await pending; destination.mockRestore(); hold.mockRestore(); stop(); await fixture.close(); }
});

test.each(['project membership', 'design system archive', 'design system root'] as const)('restarts the snapshot generation after a change to %s between drained frames', async change => {
  const fixture = await externalEditorFixture();
  const designer = await fixture.session('designer');
  const admin = await fixture.session('admin');
  const assignment = await fixture.store.access({ action: 'setMembership', projectKey: fixture.b.projectKey,
    userId: fixture.memberIds.designer, expectedVersion: 1, overrideRole: 'designer' });
  if (assignment?.version !== 2) throw new Error('Missing Designer membership');
  const healthy = { status: 'synced', version: 1, lastErrorCode: null, lastSyncedAt: 1, lastCheckedAt: 1 } as const;
  const statuses: GitStatusEvent[] = Array.from({ length: 850 }, (_, index) => ({
    type: 'git-sync-state', target: 'system', targetId: 'acl-system-' + index, view: healthy,
  }));
  statuses.push({ type: 'git-sync-state', target: 'project', targetId: fixture.b.projectKey, copyId: fixture.b.workingCopyId, view: healthy });
  const realSystem = change === 'design system root' ? 'acl-system-0' : undefined;
  if (realSystem) await fixture.success('design_create_design_system', { slug: realSystem, name: 'Status source' }, admin.headers);
  const catalog = mockCatalog(fixture, statuses, realSystem);
  const status = vi.spyOn(fixture.editor.git, 'statusSnapshot').mockImplementation(async () => ({ seq: nextGitEventSequence(), statuses }));
  const rawWrite = ServerResponse.prototype.write;
  const rawEmit = ServerResponse.prototype.emit;
  const blocked = new WeakSet<ServerResponse>();
  let releaseDrain: (() => void) | undefined;
  let blockedOnce = false;
  const emits = vi.spyOn(ServerResponse.prototype, 'emit').mockImplementation(function (this: ServerResponse, name, ...args) {
    if (blocked.has(this) && name === 'drain') return false;
    return rawEmit.call(this, name, ...args);
  });
  const writes = vi.spyOn(ServerResponse.prototype, 'write').mockImplementation(function (this: ServerResponse, ...args) {
    if (!blockedOnce && typeof args[0] === 'string' && args[0].includes('git-sync-snapshot-frame')) {
      blockedOnce = true;
      blocked.add(this);
      releaseDrain = () => {
        blocked.delete(this);
        rawEmit.call(this, 'drain');
      };
      rawWrite.apply(this, args);
      return false;
    }
    return rawWrite.apply(this, args);
  });
  try {
    for (const item of statuses) if (item.target === 'system' && item.targetId !== realSystem) {
      expect(await fixture.store.access({ action: 'registerSystem', systemId: item.targetId, userId: fixture.memberIds.admin })).toBe(true);
    }
    const stream = await openGitEvents(fixture, designer.headers);
    try {
      const frames = () => stream.events.filter(event => event.type === 'git-sync-snapshot-frame');
      await expect.poll(() => frames()).toHaveLength(1);
      const first = frames()[0];
      expect(first?.count).toBeGreaterThan(1);
      const changed = change === 'project membership' ? fixture.b.projectKey : 'acl-system-0';
      if (change === 'project membership') {
        const revoke = await fixture.raw(`/api/external/admin/projects/${fixture.b.projectKey}/members/${fixture.memberIds.designer}`,
          { ...admin.headers, 'If-Match': '"2"' }, 'DELETE');
        expect(revoke.status).toBe(200);
      } else {
        expect(first?.statuses.some(item => item.targetId === changed)).toBe(true);
        if (realSystem) {
          const root = fixture.editor.workspace.designSystemRoot(realSystem);
          await rename(root, root + '-offline');
          expect(await fixture.store.access({ action: 'readSystem', systemId: realSystem })).toMatchObject({ archiveId: null });
        } else {
          expect(await fixture.store.access({ action: 'archiveSystem', systemId: changed, archiveId: 'fixture-archive', version: 1 })).toBe(true);
        }
      }
      if (!releaseDrain) throw new Error('Snapshot was not blocked');
      releaseDrain();
      const latest = () => frames().filter(frame => frame.seq > (first?.seq ?? 0));
      await expect.poll(() => latest().length).toBe(first?.count);
      expect(frames().filter(frame => frame.seq === first?.seq)).toHaveLength(1);
      expect(latest().flatMap(frame => frame.statuses).some(item => item.targetId === changed)).toBe(false);
      expect(latest().flatMap(frame => frame.statuses)).toHaveLength(850);
      if (realSystem) {
        const visible = 'acl-system-1';
        const workspace = fixture.editor.workspace;
        const lookup = workspace.designSystemAvailable.bind(workspace);
        const fakeAvailable = vi.spyOn(workspace, 'designSystemAvailable').mockImplementation((id, mode) =>
          id === visible ? Promise.resolve(true) : lookup(id, mode));
        try {
          await fixture.editor.git.dropLibrary(realSystem);
          await fixture.editor.git.dropLibrary(visible);
          const deltas = () => stream.events.filter(event => event.type === 'git-library-changed').map(event => event.systemId);
          await expect.poll(deltas).toEqual([visible]);
        } finally { fakeAvailable.mockRestore(); }
      }
    } finally { stream.close(); }
  } finally { catalog.mockRestore(); writes.mockRestore(); emits.mockRestore(); status.mockRestore(); await fixture.close(); }
}, 40_000);

test.each(['quiet changes', 'one-target delta'] as const)('updates a completed Git snapshot on the same stream for %s', async scenario => {
  const fixture = await externalEditorFixture();
  const systemId = 'root-visibility';
  const { headers } = await fixture.session('admin');
  const workspace = fixture.editor.workspace;
  await fixture.success('design_create_design_system', { slug: systemId, name: 'Status source' }, headers);
  const root = workspace.designSystemRoot(systemId);
  const view = { status: 'synced', version: 1, lastErrorCode: null, lastSyncedAt: 1, lastCheckedAt: 1 } as const;
  const snapshot = vi.spyOn(fixture.editor.git, 'statusSnapshot').mockImplementation(async () => ({
    seq: nextGitEventSequence(), statuses: [{ type: 'git-sync-state', target: 'system', targetId: systemId, view }],
  }));
  const catalog = vi.spyOn(workspace, 'listDesignSystems');
  const lookup = vi.spyOn(workspace, 'designSystemAvailable');
  const stream = await openGitEvents(fixture, headers);
  try {
    const frames = () => stream.events.filter(event => event.type === 'git-sync-snapshot-frame');
    await expect.poll(() => frames().at(-1)).toMatchObject({ count: 1, statuses: [{ targetId: systemId, view }] });
    const initial = frames().at(-1)?.seq ?? 0;
    if (scenario === 'one-target delta') {
      catalog.mockClear();
      await fixture.editor.git.publishStatus('system', systemId);
      await expect.poll(() => stream.events.find(event => event.type === 'git-sync-state')).toMatchObject({ target: 'system', targetId: systemId });
      expect(lookup).toHaveBeenCalledExactlyOnceWith(systemId, 'external');
      expect(catalog).not.toHaveBeenCalled();
      return;
    }

    await rename(root, root + '-offline');
    await expect.poll(() => frames().at(-1), { timeout: 12_000 }).toMatchObject({ count: 1, statuses: [] });
    const removed = frames().at(-1)?.seq ?? 0;
    expect(removed).toBeGreaterThan(initial);
    await rename(root + '-offline', root);
    await expect.poll(() => frames().at(-1), { timeout: 12_000 }).toMatchObject({ count: 1, statuses: [{ targetId: systemId, view }] });
    expect(frames().at(-1)?.seq).toBeGreaterThan(removed);
    expect(stream.response.destroyed).toBe(false);
  } finally {
    stream.close();
    snapshot.mockRestore();
    catalog.mockRestore();
    lookup.mockRestore();
    await fixture.close();
  }
}, 40_000);

test('revokes a later SSE session while an earlier stream is waiting for the shared filesystem observation', async () => {
  const fixture = await externalEditorFixture();
  const systemId = 'slow-availability';
  const admin = await fixture.session('admin');
  const designer = await fixture.session('designer');
  await fixture.success('design_create_design_system', { slug: systemId, name: 'Slow availability' }, admin.headers);
  const snapshot = vi.spyOn(fixture.editor.git, 'statusSnapshot').mockImplementation(async () => ({
    seq: nextGitEventSequence(), statuses: [{ type: 'git-sync-state', target: 'system', targetId: systemId,
      view: { status: 'synced', version: 1, lastErrorCode: null, lastSyncedAt: 1, lastCheckedAt: 1 } }],
  }));
  const observing = await openGitEvents(fixture, admin.headers);
  const revoked = await openGitEvents(fixture, designer.headers);
  let unblock = () => {};
  const delayed = new Promise<Set<string>>(resolve => { unblock = () => resolve(new Set([systemId])); });
  let readStarted = false;
  let scan: ReturnType<typeof vi.spyOn> | undefined;
  let sweep: Promise<void> | undefined;
  try {
    await expect.poll(() => observing.events.find(event => event.type === 'git-sync-snapshot-frame')).toBeDefined();
    await expect.poll(() => revoked.events.find(event => event.type === 'git-sync-snapshot-frame')).toBeDefined();
    scan = vi.spyOn(ResourceOwners.prototype, 'availableSystems').mockImplementationOnce(() => {
      readStarted = true;
      return delayed;
    });
    sweep = fixture.editor.recheckCredentials();
    await expect.poll(() => readStarted, { timeout: 12_000 }).toBe(true);
    await fixture.store.revokeSession({ digest: designer.digest, now: Date.now() });
    let swept = false;
    const recheck = fixture.editor.recheckCredentials().then(() => { swept = true; });
    await expect.poll(() => swept, { timeout: 2000 }).toBe(true);
    await recheck;
    await expect.poll(() => revoked.events).toContainEqual({ type: 'session-ended' });
    expect(observing.response.destroyed).toBe(false);
  } finally {
    unblock();
    observing.close();
    revoked.close();
    await sweep;
    scan?.mockRestore();
    snapshot.mockRestore();
    await fixture.close();
  }
}, 30_000);
