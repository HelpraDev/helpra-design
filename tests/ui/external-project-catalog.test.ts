import { expect, test, vi } from 'vitest';
import { ApiError } from '../../src/ui/ApiError.js';
import { DesignClient } from '../../src/ui/api.js';
import type { WorkingCopy } from '../../src/ui/homeModels.js';
import { loadMoreProjects, projectCatalogKey, readProjectCatalog, refreshProjectCatalog } from '../../src/ui/external/project-catalog.js';
import { ExternalAuthError } from '../../src/ui/external/api.js';
import { saveProjectMembership } from '../../src/ui/external/project-membership-action.js';
import { SessionResources } from '../../src/ui/external/resource-cache.js';

test('refresh retains projects from Show more using the new catalog cursor and updates their canvases', async () => {
  const client = new DesignClient('', 'https://design.example.test');
  const cache = new SessionResources();
  const projects = Array.from({ length: 48 }, (_, index): WorkingCopy => ({
    workingCopyId: `copy-${index}`, projectId: `project-${index}`, lastOpenedAt: '',
    canvases: ['landing', 'admin'].map(id => ({ id, name: id, pageCount: 1, artboardCount: 1, pendingApprovalCount: 0 })),
  }));
  const target = projects.at(-1);
  if (!target) throw new Error('Expected a project on page two');
  const updated = { ...target, canvases: target.canvases?.slice(0, 1) };
  const identity = { mode: 'external', actor: 'human', authMode: 'external_session',
    previewOrigin: 'https://preview.design.example.test', operations: [] } as const;
  await cache.refresh(projectCatalogKey, async () => ({ identity, projects, total: 49, nextCursor: '48:old' }));
  const request = vi.spyOn(client, 'requestJson')
    .mockResolvedValueOnce({ identity, projects: projects.slice(0, 24), total: 49, nextCursor: '24:new' })
    .mockResolvedValueOnce({ identity, projects: [...projects.slice(24, -1), updated], total: 49, nextCursor: '48:new' });

  await cache.refresh(projectCatalogKey, (signal, previous) => readProjectCatalog(client, signal, previous), true);

  expect(request.mock.calls.map(([route]) => route)).toEqual(['/api/editor-catalog', '/api/editor-catalog?cursor=24%3Anew']);
  expect(cache.get(projectCatalogKey)?.data).toEqual({ identity, projects: [...projects.slice(0, -1), updated], total: 49, nextCursor: '48:new' });
});

const identity = { mode: 'external', actor: 'human', authMode: 'external_session',
  previewOrigin: 'https://preview.design.example.test', operations: [] } as const;

test('revalidates the warm Home member count after a rejected membership write', async () => {
  const client = new DesignClient('', 'https://design.example.test');
  const cache = new SessionResources();
  const project = { workingCopyId: 'copy', projectId: 'project', lastOpenedAt: '', memberCount: 0 };
  const old = { identity, projects: [project], total: 1 };
  const updated = { ...old, projects: [{ ...project, memberCount: 1 }] };
  const error = new ExternalAuthError('membership_conflict', undefined, 409);
  await cache.refresh(projectCatalogKey, async () => old);
  const request = vi.spyOn(client, 'requestJson').mockResolvedValue(updated);
  await expect(saveProjectMembership(vi.fn().mockRejectedValue(error), () => refreshProjectCatalog(cache, client))).rejects.toBe(error);
  await vi.waitFor(() => expect(cache.get(projectCatalogKey)).toMatchObject({ data: updated }));
  expect(cache.get(projectCatalogKey)?.blocked).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(1);
});
const projects = Array.from({ length: 49 }, (_, index): WorkingCopy => ({
  workingCopyId: `copy-${index}`, projectId: `project-${index}`, lastOpenedAt: '',
}));
const page = (start: number, end: number, version: string) => ({ identity, projects: projects.slice(start, end),
  total: projects.length, nextCursor: end < projects.length ? `${end}:${version}` : undefined });
const firstPage = '/api/editor-catalog';
const morePage = (version: string) => `${firstPage}?cursor=24%3A${version}`;

async function setup(loaded: number) {
  const client = new DesignClient('', 'https://design.example.test');
  const cache = new SessionResources();
  await cache.refresh(projectCatalogKey, async () => page(0, loaded, 'old'));
  const refresh = () => cache.refresh(projectCatalogKey, (signal, previous) => readProjectCatalog(client, signal, previous), true);
  return { cache, client, refresh, request: vi.spyOn(client, 'requestJson') };
}

function delayedPage() {
  let resolve: (value: ReturnType<typeof page>) => void = () => { throw new Error('Missing page resolver'); };
  const promise = new Promise<ReturnType<typeof page>>(finish => { resolve = finish; });
  return { promise, resolve };
}

test.each([[409, 'source_conflict'], [404, 'missing_reference']] as const)(
  'restarts from page one on a page-two HTTP %s and reloads the previous depth', async (status, code) => {
    const { cache, refresh, request } = await setup(48);
    request.mockResolvedValueOnce(page(0, 24, 'raced'))
      .mockRejectedValueOnce(new ApiError(code, 'Catalog changed', undefined, status))
      .mockResolvedValueOnce(page(0, 24, 'new')).mockResolvedValueOnce(page(24, 48, 'new'));

    await refresh();

    expect(request.mock.calls.map(([route]) => route)).toEqual([firstPage, morePage('raced'), firstPage, morePage('new')]);
    expect(cache.get(projectCatalogKey)).toMatchObject({ data: page(0, 48, 'new') });
    expect(cache.get(projectCatalogKey)?.failure).toBeUndefined();
  },
);

test('a persistent catalog conflict retains the previous list with an error until Retry succeeds', async () => {
  const { cache, refresh, request } = await setup(48);
  request.mockResolvedValueOnce(page(0, 24, 'raced'))
    .mockRejectedValueOnce(new ApiError('source_conflict', 'Catalog changed', undefined, 409))
    .mockResolvedValueOnce(page(0, 24, 'retry'))
    .mockRejectedValueOnce(new ApiError('missing_reference', 'Resource unavailable', undefined, 404));

  await refresh();
  expect(request).toHaveBeenCalledTimes(4);
  expect(cache.get(projectCatalogKey)).toMatchObject({ data: page(0, 48, 'old'), failure: { error: { code: 'source_conflict' } } });

  request.mockResolvedValueOnce(page(0, 24, 'new')).mockResolvedValueOnce(page(24, 48, 'new'));
  await refresh();
  expect(cache.get(projectCatalogKey)).toMatchObject({ data: page(0, 48, 'new') });
  expect(cache.get(projectCatalogKey)?.failure).toBeUndefined();
});

test.each([[401, 'unauthorized'], [403, 'forbidden']] as const)(
  'HTTP %s during pagination clears cached projects without retrying', async (status, code) => {
    const { cache, refresh, request } = await setup(48);
    const error = new ApiError(code, 'Access changed', undefined, status);
    request.mockResolvedValueOnce(page(0, 24, 'new')).mockRejectedValueOnce(error);
    await refresh();
    expect(request).toHaveBeenCalledTimes(2);
    expect(cache.get(projectCatalogKey)).toEqual({ failure: { error } });
  },
);

test('Show more during a refresh reads the new continuation and retains both pages', async () => {
  const { cache, client, refresh, request } = await setup(24);
  const first = delayedPage();
  request.mockReturnValueOnce(first.promise).mockResolvedValueOnce(page(24, 48, 'new'));
  const updating = refresh();
  const more = loadMoreProjects(cache, client);
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  first.resolve(page(0, 24, 'new'));
  await Promise.all([updating, more]);

  expect(request.mock.calls.map(([route]) => route)).toEqual([firstPage, morePage('new')]);
  expect(cache.get(projectCatalogKey)?.data).toEqual(page(0, 48, 'new'));
});

test('refresh during Show more discards the old request and resumes from the new continuation', async () => {
  const { cache, client, refresh, request } = await setup(24);
  const older = delayedPage();
  const first = delayedPage();
  request.mockReturnValueOnce(older.promise).mockReturnValueOnce(first.promise).mockResolvedValueOnce(page(24, 48, 'new'));
  const more = loadMoreProjects(cache, client);
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  const updating = refresh();
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  expect(request.mock.calls[0]?.[1].signal?.aborted).toBe(true);
  older.resolve(page(24, 48, 'old'));
  first.resolve(page(0, 24, 'new'));
  await Promise.all([updating, more]);

  expect(request.mock.calls.map(([route]) => route)).toEqual([morePage('old'), firstPage, morePage('new')]);
  expect(cache.get(projectCatalogKey)?.data).toEqual(page(0, 48, 'new'));
});

test('a terminal restore refresh failure unblocks the cached list and exposes Retry', async () => {
  const { cache, client, refresh, request } = await setup(48);
  request.mockResolvedValueOnce(page(0, 24, 'raced'))
    .mockRejectedValueOnce(new ApiError('source_conflict', 'Catalog changed', undefined, 409))
    .mockResolvedValueOnce(page(0, 24, 'retry'))
    .mockRejectedValueOnce(new ApiError('missing_reference', 'Resource unavailable', undefined, 404));
  const pending = refreshProjectCatalog(cache, client);
  expect(cache.get(projectCatalogKey)).toMatchObject({ data: page(0, 48, 'old'), blocked: true });
  await pending;
  expect(cache.get(projectCatalogKey)?.blocked).toBeUndefined();
  expect(cache.get(projectCatalogKey)).toMatchObject({ data: page(0, 48, 'old'), failure: { error: { code: 'source_conflict' } } });
  request.mockResolvedValueOnce(page(0, 24, 'new')).mockResolvedValueOnce(page(24, 48, 'new'));
  await refresh();
  expect(cache.get(projectCatalogKey)?.data).toEqual(page(0, 48, 'new'));
  expect(cache.get(projectCatalogKey)?.failure).toBeUndefined();
});

test.each([[401, 'unauthorized'], [403, 'forbidden']] as const)(
  'HTTP %s on a restore refresh evicts the blocked list', async (status, code) => {
    const { cache, client, request } = await setup(24);
    const error = new ApiError(code, 'Access changed', undefined, status);
    request.mockRejectedValueOnce(error);
    const pending = refreshProjectCatalog(cache, client);
    expect(cache.get(projectCatalogKey)?.blocked).toBe(true);
    await pending;
    expect(cache.get(projectCatalogKey)).toEqual({ failure: { error } });
    expect(request).toHaveBeenCalledTimes(1);
  },
);

test('Show more uses its only restart when the continuation conflicts', async () => {
  const { cache, client, request } = await setup(24);
  request.mockRejectedValueOnce(new ApiError('source_conflict', 'Continuation expired', undefined, 409))
    .mockRejectedValueOnce(new ApiError('source_conflict', 'Page-one recovery conflicted', undefined, 409))
    .mockRejectedValueOnce(new ApiError('source_conflict', 'Unexpected second restart', undefined, 409));

  await loadMoreProjects(cache, client);

  expect(request.mock.calls.map(([route]) => route)).toEqual([morePage('old'), firstPage]);
  expect(cache.get(projectCatalogKey)).toMatchObject({ data: page(0, 24, 'old'), failure: { error: { message: 'Page-one recovery conflicted' } } });
});

test('aborted Show more waits for the superseding refresh despite a previous failure', async () => {
  const { cache, client, refresh, request } = await setup(24);
  const previousFailure = new ApiError('service_unavailable', 'Previous refresh failed', undefined, 503);
  request.mockRejectedValueOnce(previousFailure);
  await refresh();
  const first = delayedPage();
  const onAbort = vi.fn();
  request.mockImplementationOnce((_route, { signal }) => new Promise<never>((_resolve, reject) => {
    signal?.addEventListener('abort', () => { onAbort(); reject(signal.reason); }, { once: true });
  })).mockReturnValueOnce(first.promise).mockResolvedValueOnce(page(24, 48, 'new'));

  const onMoreFinished = vi.fn();
  const more = loadMoreProjects(cache, client).then(onMoreFinished);
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  const updating = refresh();
  try {
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
    await new Promise<void>(resolve => { setImmediate(resolve); });
    expect(onAbort).toHaveBeenCalledOnce();
    expect(cache.get(projectCatalogKey)?.failure?.error).toBe(previousFailure);
    expect(onMoreFinished).not.toHaveBeenCalled();
  } finally {
    first.resolve(page(0, 24, 'new'));
    await Promise.all([updating, more]);
  }
  expect(request.mock.calls.map(([route]) => route)).toEqual([firstPage, firstPage, firstPage, morePage('new')]);
  expect(cache.get(projectCatalogKey)?.data).toEqual(page(0, 48, 'new'));
});

test.each([true, false])('Show more reloads stale page one and clears the error only on success (%s)', async succeeds => {
  const { cache, client, refresh, request } = await setup(24);
  const unavailable = new ApiError('service_unavailable', 'Catalog unavailable', undefined, 503);
  request.mockRejectedValueOnce(unavailable);
  await refresh();
  const refreshedFirst = page(0, 24, 'old');
  refreshedFirst.projects = refreshedFirst.projects.map((project, index) => index === 0 ? { ...project, name: 'Renamed project' } : project);
  request.mockResolvedValueOnce(refreshedFirst);
  if (succeeds) request.mockResolvedValueOnce(page(24, 48, 'old'));
  else request.mockRejectedValueOnce(unavailable);

  await loadMoreProjects(cache, client);

  expect(request.mock.calls.map(([route]) => route)).toEqual([firstPage, firstPage, morePage('old')]);
  const snapshot = cache.get(projectCatalogKey);
  expect(snapshot?.data).toEqual(succeeds ? { ...page(0, 48, 'old'), projects: [...refreshedFirst.projects, ...projects.slice(24, 48)] }
    : page(0, 24, 'old'));
  expect(snapshot?.failure?.error).toBe(succeeds ? undefined : unavailable);
});
