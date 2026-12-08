import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { externalIntegrationApi, gitFoldersSchema, gitProfileSchema, gitSubdirSchema } from '../../src/contracts/external-integrations.js';
import { externalEditorFixture, type ExternalEditorFixture } from '../fixtures/external-editor.js';
import { errorCode, result } from '../fixtures/external-account.js';
import { gitOrigins, gitProviderFixture, gitTokens } from '../fixtures/external-git-provider.js';
import { createService } from '../../src/service/index.js';

let fixture: ExternalEditorFixture;
let provider: Awaited<ReturnType<typeof gitProviderFixture>>;
const profiles = externalIntegrationApi.profiles;
const query = new URLSearchParams({ repositoryId: '10', repositoryPath: 'alpha/portal-design', branch: 'next/release', kind: 'project' });
const tree = (path: string) => ({ path, mode: '040000', type: 'tree' as const });
const blob = (path: string, mode = '100644') => ({ path, mode, type: 'blob' as const });

beforeAll(async () => {
  provider = await gitProviderFixture(550);
  fixture = await externalEditorFixture({ integrationNetwork: provider.network });
});
afterAll(async () => { await fixture?.close(); await provider?.close(); });

async function profile(kind: 'github' | 'gitlab', label: string) {
  const { headers } = await fixture.session('admin');
  const saved = result(await fixture.raw(profiles, headers, 'POST', {
    label, provider: kind, baseOrigin: gitOrigins[kind], secret: gitTokens[kind],
  }), gitProfileSchema);
  return { endpoint: profiles + '/' + saved.id + '/folders', headers };
}

it.each(['github', 'gitlab'] as const)('discovers portable folders through %s, including root and escaped branch names', async kind => {
  const { endpoint, headers } = await profile(kind, kind + ' folders');
  provider.tree([
    tree('aaa'), tree('nested'), tree('nested/design'), tree('.git/inside'), tree('.system/cache'), tree('../escape'),
    tree('/absolute'), tree('with\\backslash'), tree('control\u007fcharacter'), tree('encoded%2fpath'),
    blob('system.json'), blob('nested/design/design.json'), blob('nested/design/design.manifest.json'), blob('aaa/system.json'),
    blob('aaa/design.json', '120000'), blob('../design.json'), blob('.git/design.json'),
  ]);
  const projects = result(await fixture.raw(endpoint + '?' + query, headers), gitFoldersSchema);
  expect(projects).toEqual({ items: [
    { path: 'nested/design', manifest: true }, { path: '', manifest: false }, { path: 'aaa', manifest: false }, { path: 'nested', manifest: false },
  ], truncated: false });
  const systems = new URLSearchParams(query); systems.set('kind', 'system');
  expect(result(await fixture.raw(endpoint + '?' + systems, headers), gitFoldersSchema).items.slice(0, 2)).toEqual([
    { path: '', manifest: true }, { path: 'aaa', manifest: true },
  ]);
  expect(provider.traffic.some(row => row.provider === kind && row.path.endsWith('/branches/next%2Frelease'))).toBe(true);
  const path = endpoint + '?' + query;
  expect((await fixture.raw(path, (await fixture.session('designer')).headers)).status).toBe(403);
  expect((await fixture.raw(path)).status).toBe(401);
  expect((await fixture.raw(path, headers, 'GET', undefined, true)).status).toBeGreaterThanOrEqual(400);
  expect(errorCode(await fixture.raw(path + '&branch=main', headers))).toBe('invalid_input');
  expect(errorCode(await fixture.raw(path + '&baseOrigin=https%3A%2F%2Felsewhere.invalid', headers))).toBe('invalid_input');
});

it.each(['github', 'gitlab'] as const)('bounds %s results by depth, entry and provider limits', async kind => {
  const { endpoint, headers } = await profile(kind, kind + ' limits');
  provider.tree([
    tree('a/b/c/d/e/f/too-deep'), ...Array.from({ length: 900 }, (_, i) => tree('folder-' + i)),
  ], true);
  const hints = result(await fixture.raw(endpoint + '?' + query, headers), gitFoldersSchema);
  expect(hints.truncated).toBe(true);
  expect(hints.items).toHaveLength(301);
  expect(hints.items.every(item => item.path.split('/').length <= 6)).toBe(true);
});

it('checks a typed nested GitLab folder at the selected ref beyond the recursive listing limit', async () => {
  const { endpoint, headers } = await profile('gitlab', 'Exact folder');
  const path = 'example-catalog/workspace';
  provider.tree([...Array.from({ length: 812 }, (_, i) => tree('example-project/' + i)), tree(path), blob(path + '/design.manifest.json')]);
  const listing = result(await fixture.raw(endpoint + '?' + query, headers), gitFoldersSchema);
  expect(listing.truncated).toBe(true);
  expect(listing.items.some(item => item.path === path)).toBe(false);
  const inspect = (subdir: string) => fixture.raw(endpoint + '?' + query + '&subdir=' + encodeURIComponent(subdir), headers);
  expect(result(await inspect(path), gitFoldersSchema)).toEqual({ items: [{ path, manifest: true }], truncated: false });
  expect(result(await inspect('design-catalog/new'), gitFoldersSchema)).toEqual({ items: [], truncated: false });
  expect(errorCode(await inspect('../outside'))).toBe('invalid_input');
});

it('reports empty repositories, unavailable branches, rate limits, timeouts and redirects without leaking provider output', async () => {
  const { endpoint, headers } = await profile('gitlab', 'Error folders');
  const path = endpoint + '?' + query;
  provider.empty(true);
  try {
    expect(result(await fixture.raw(path, headers), gitFoldersSchema)).toEqual({ items: [], truncated: false });
  } finally { provider.empty(false); }
  const nonexistent = new URLSearchParams(query); nonexistent.set('branch', 'no-such-branch');
  expect(errorCode(await fixture.raw(endpoint + '?' + nonexistent, headers))).toBe('git_target_not_found');
  try {
    for (const [mode, code] of [
      [429, 'git_rate_limited'], ['timeout', 'integration_network_unavailable'], ['redirect', 'integration_network_unavailable'],
    ] as const) {
      provider.error(mode);
      const response = await fixture.raw(path, headers);
      expect(errorCode(response)).toBe(code);
      expect(response.body).not.toContain(gitTokens.gitlab);
    }
  } finally { provider.error(undefined); }
  for (const unsafe of ['../outside', '/absolute', '.git/hooks', 'inner/.GIT', '.system/state', 'a\\b', 'a/%2e%2e', 'a/\u0000b']) {
    expect(gitSubdirSchema.safeParse(unsafe).success, unsafe).toBe(false);
  }
});

it.each([['project', 'design.json'], ['system', 'system.json']] as const)(
  'retains a late %s manifest beyond the ordinary folder limit', async (kind, manifest) => {
    const { endpoint, headers } = await profile('gitlab', kind + ' priority');
    const late = 'folder-320';
    provider.tree([...Array.from({ length: 350 }, (_, index) => tree('folder-' + index)), blob(late + '/' + manifest)]);
    const input = new URLSearchParams(query);
    input.set('kind', kind);
    const hints = result(await fixture.raw(endpoint + '?' + input, headers), gitFoldersSchema);
    expect(hints).toMatchObject({ truncated: true });
    expect(hints.items).toHaveLength(301);
    expect(hints.items[0]).toEqual({ path: late, manifest: true });
  });

it('releases four provider sockets and serves the current selection after local clients disconnect', async () => {
  const slow = await gitProviderFixture(12_000);
  const directory = await mkdtemp(path.join(tmpdir(), 'helpra-git-abort-'));
  const service = await createService({ stateDir: directory, integrationNetwork: slow.network });
  const controllers = Array.from({ length: 4 }, () => new AbortController());
  try {
    const profile = gitProfileSchema.parse((await (await fetch(service.controlOrigin + profiles, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Cancellation fixture', provider: 'github', baseOrigin: gitOrigins.github, secret: gitTokens.github }),
    })).json()).data);
    const repositories = service.controlOrigin + profiles + '/' + profile.id + '/repositories';
    slow.stallPage(true);
    const pending = controllers.map(({ signal }) => fetch(repositories + '?page=2', { signal }).catch(error => error as Error));
    await vi.waitFor(() => expect(slow.traffic.filter(entry => entry.path === '/user/repos')).toHaveLength(5), { timeout: 5000 });
    expect((await fetch(repositories + '?page=1')).status).toBe(429);
    controllers.forEach(controller => controller.abort());
    for (const response of await Promise.all(pending)) expect(response).toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(slow.closedStalls).toBe(4), { timeout: 2500 });
    const current = await fetch(repositories + '?page=1');
    expect(current.status).toBe(200);
  } finally {
    controllers.forEach(controller => controller.abort());
    await service.close();
    await slow.close();
    await rm(directory, { recursive: true, force: true });
  }
});
