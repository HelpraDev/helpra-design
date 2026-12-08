import { createServer } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { GitProvider } from '../../src/contracts/external-integrations.js';
import { integrationFixtureNetwork } from './external-integration-network.js';

export const githubHost = 'api.github.com';
export const gitlabHost = 'gitlab.example.test';
export const gitOrigins = { github: 'https://github.com', gitlab: `https://${gitlabHost}` } as const;
export const gitTokens = { github: 'ghp_fixture_private_26d8d13a', gitlab: 'mock:gitlab-profile' } as const;
export const alternateToken = 'mock:github-rotated';
export const firstOid = '1'.repeat(40);
export const nextOid = '2'.repeat(40);
export type GitlabScopeResponse = readonly string[] | 401 | 403 | 404;

function repo(provider: GitProvider, id: number, fullName: string, writable = true) {
  return {
    id, default_branch: 'main', archived: false,
    ...(provider === 'github' ? { full_name: fullName, permissions: { push: writable } }
      : { path_with_namespace: fullName, permissions: { project_access: { access_level: writable ? 30 : 20 } } }),
  };
}

function branch(provider: GitProvider, name: string) {
  const oid = name === 'main' ? firstOid : nextOid;
  return { name, protected: name === 'production', ...(provider === 'github' ? { commit: { sha: oid } }
    : { can_push: name !== 'viewer', commit: { id: oid } }) };
}

export async function gitProviderFixture(timeoutMs?: number) {
  const rig = await integrationFixtureNetwork([githubHost, gitlabHost], timeoutMs);
  const traffic: { provider: GitProvider; path: string; method: string | undefined }[] = [];
  let stalledPage = false;
  let closedStalls = 0;
  const gitlabScopes = new Map<string, GitlabScopeResponse>([[gitTokens.gitlab, ['api']]]);
  let errorMode: 401 | 403 | 429 | 'timeout' | 'redirect' | undefined;
  let treeRows: { path: string; type: 'tree' | 'blob'; mode: string }[] = [];
  let treeTruncated = false;
  let emptyRepository = false;

  function route(req: IncomingMessage, res: ServerResponse) {
    const provider = req.headers.host === githubHost ? 'github' : 'gitlab';
    const url = new URL(req.url ?? '/', 'https://' + req.headers.host);
    const prefix = provider === 'github' ? '' : '/api/v4';
    const path = url.pathname.slice(prefix.length);
    const page = Number(url.searchParams.get('page') ?? '1');
    const token = provider === 'github' ? req.headers.authorization?.slice(7) : req.headers['private-token'];
    const output = (code: number, body: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    traffic.push({ provider, path: url.pathname, method: req.method });
    if (stalledPage && path === '/user/repos' && page === 2) {
      res.once('close', () => closedStalls++);
      return;
    }
    if (req.method !== 'GET' || !url.pathname.startsWith(prefix)) return output(400, {});
    if (errorMode === 'timeout') return;
    if (errorMode === 'redirect') {
      res.setHeader('Location', 'https://elsewhere.invalid');
      return output(302, {});
    }
    if (errorMode) return output(errorMode, { message: token });
    const scopes = typeof token === 'string' ? gitlabScopes.get(token) : undefined;
    if (provider === 'gitlab' ? scopes === undefined : token !== gitTokens.github && token !== alternateToken) {
      return output(401, { message: token });
    }
    if (path === '/user') return output(200, provider === 'github' ? { login: 'fixture-owner' } : { username: 'fixture-bot' });
    if (path === '/personal_access_tokens/self' && provider === 'gitlab' && scopes !== undefined) {
      return typeof scopes === 'number' ? output(scopes, {}) : output(200, { scopes });
    }
    if (path === (provider === 'github' ? '/user/repos' : '/projects')) {
      if (page === 1) {
        if (provider === 'github') res.setHeader('Link', '<https://untrusted.invalid/?page=2>; rel="next"');
        else res.setHeader('X-Next-Page', '2');
        return output(200, [repo(provider, 10, 'alpha/portal-design'), repo(provider, 30, 'alpha/read-only', false)]);
      }
      if (page === 2) return output(200, [repo(provider, 20, 'alpha/second-design')]);
      return output(200, []);
    }
    if (path.startsWith('/repos/alpha/portal-design/git/trees/') || path === '/projects/10/repository/tree') {
      if (provider === 'github') return output(200, { tree: treeRows, truncated: treeTruncated });
      const folder = url.searchParams.get('path');
      const rows = folder ? treeRows.filter(entry => entry.path.startsWith(folder + '/') && !entry.path.slice(folder.length + 1).includes('/')) : treeRows;
      if (folder && !rows.length) return output(404, {});
      const start = (page - 1) * 100;
      if (start + 100 < rows.length) res.setHeader('X-Next-Page', String(page + 1));
      return output(200, rows.slice(start, start + 100));
    }
    const match = provider === 'github' ? /^\/repos\/alpha\/(portal-design|second-design|read-only)(\/branches)?(?:\/(.+))?$/u.exec(path)
      : /^\/projects\/(10|20|30)(\/repository\/branches)?(?:\/(.+))?$/u.exec(path);
    if (!match) return output(404, {});
    const id = ({ 'portal-design': 10, 'second-design': 20, 'read-only': 30 } as Record<string, number>)[match[1] ?? ''] ?? Number(match[1]);
    const names = { 10: 'alpha/portal-design', 20: 'alpha/second-design', 30: 'alpha/read-only' } as const;
    if (!match[2] && (id === 10 || id === 20 || id === 30)) return output(200, {
      ...repo(provider, id, names[id], id !== 30), default_branch: emptyRepository ? null : 'main',
    });
    if (match[3]) {
      if (emptyRepository) return output(404, {});
      const name = decodeURIComponent(match[3]);
      if (['main', 'next/release', 'production', 'viewer'].includes(name)) return output(200, branch(provider, name));
      return output(404, {});
    }
    if (emptyRepository) return output(200, []);
    if (page === 1) {
      if (provider === 'github') res.setHeader('Link', '<https://api.github.com/?page=2>; rel="next"');
      else res.setHeader('X-Next-Page', '2');
      return output(200, ['main', 'production', 'viewer'].map(name => branch(provider, name)));
    }
    return output(200, page === 2 ? [branch(provider, 'next/release')] : []);
  }

  const server = createServer(rig.tls, route);
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No Git mock port.');
  rig.map('git', githubHost, 443, address.port);
  rig.map('git', gitlabHost, 443, address.port);
  return {
    network: rig.network, traffic,
    tree(rows: typeof treeRows, truncated = false) { treeRows = rows; treeTruncated = truncated; },
    stallPage(enabled: boolean) { stalledPage = enabled; },
    get closedStalls() { return closedStalls; },
    empty(enabled: boolean) { emptyRepository = enabled; },
    error(mode: typeof errorMode) { errorMode = mode; },
    gitlabToken(token: string, scopes: GitlabScopeResponse) { gitlabScopes.set(token, scopes); },
    async close() { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); await rig.close(); },
  };
}
