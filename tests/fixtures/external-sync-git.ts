import { execFile, spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { gitBindingViewSchema, gitProfileSchema, externalIntegrationApi } from '../../src/contracts/external-integrations.js';
import type { ExternalEditorFixture } from './external-editor.js';
import { matchVersion, result } from './external-account.js';
import { integrationFixtureNetwork } from './external-integration-network.js';

export const gitSyncHost = 'git-sync.example.test';
export const gitSyncOrigin = 'https://' + gitSyncHost;
export const gitSyncSecret = 'mock:gitlab-sync';
const run = promisify(execFile);
const fixtureEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', LC_ALL: 'C',
  GIT_AUTHOR_NAME: 'Fixture author', GIT_COMMITTER_NAME: 'Fixture author',
  GIT_AUTHOR_EMAIL: 'fixture@example.test', GIT_COMMITTER_EMAIL: 'fixture@example.test' };
export async function gitFixtureCommand(cwd: string, ...args: string[]): Promise<string> {
  return (await run('git', args, { cwd, env: fixtureEnv })).stdout.trimEnd();
}

function repoName(id: number) { return 'alpha/' + (id === 10 ? 'design-a' : 'design-b'); }
function repoRecord(id: number) {
  return { id, path_with_namespace: repoName(id), archived: false, default_branch: 'main',
    permissions: { project_access: { access_level: 40 } } };
}

export async function externalSyncProvider() {
  const directory = await mkdtemp(path.join(tmpdir(), 'helpra-git-remotes-'));
  const rig = await integrationFixtureNetwork([gitSyncHost], 8000);
  const traffic: { url: string; accepted: boolean }[] = [];
  const metadataReads: { ref: string; file: string }[] = [];
  let uploadPackBytes = 0;
  const repos = new Map<number, { bare: string; checkout: string; defaultBranch?: string | null }>();
  const children = new Set<ReturnType<typeof spawn>>();
  const hiddenOutput: string[] = [];
  let protectedBranch = false;
  let secret = gitSyncSecret;
  const userPass = () => Buffer.from('Basic ' + Buffer.from('oauth2:' + secret).toString('base64'));
  let pauseReceive: Promise<void> | undefined;
  let interruptedReceive: { captured: boolean; disposition: Promise<boolean>; complete(): void; fail(error: unknown): void } | undefined;
  let pauseUpload: { arrived(): void; wait: Promise<void> } | undefined;

  async function prepare(id: number) {
    const bare = path.join(directory, repoName(id) + '.git');
    const checkout = path.join(directory, 'checkout-' + id);
    await mkdir(path.dirname(bare), { recursive: true });
    await mkdir(checkout);
    await gitFixtureCommand(directory, 'init', '--bare', '--initial-branch=main', bare);
    await gitFixtureCommand(checkout, 'init', '--initial-branch=main');
    return { bare, checkout };
  }

  function serveGit(request: IncomingMessage, response: ServerResponse, url: URL, repoPath: string, body?: Buffer) {
    const protocol = request.headers['git-protocol'];
    const child = spawn('git', ['http-backend'], { env: { ...fixtureEnv,
      GIT_PROJECT_ROOT: directory, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: repoPath,
      QUERY_STRING: url.search.slice(1), REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers['content-type'], CONTENT_LENGTH: request.headers['content-length'],
      HTTP_GIT_PROTOCOL: typeof protocol === 'string' ? protocol : undefined, REMOTE_USER: 'fixture',
    } });
    children.add(child);
    child.on('close', () => children.delete(child));
    child.stderr.on('data', (bytes: Buffer) => hiddenOutput.push(bytes.toString('utf8')));
    child.on('error', () => response.destroy());
    child.stdin.on('error', () => undefined);
    if (response.destroyed) {
      child.stdout.resume();
      child.stdin.end(body);
      return child;
    }
    response.on('close', () => child.kill());
    if (body) child.stdin.end(body);
    else request.pipe(child.stdin);
    let header = Buffer.alloc(0);
    let headersSent = false;
    const write = (bytes: Buffer) => {
      if (url.pathname.endsWith('/git-upload-pack')) uploadPackBytes += bytes.length;
      response.write(bytes);
    };
    child.stdout.on('data', (chunk: Buffer) => {
      if (headersSent) { write(chunk); return; }
      header = Buffer.concat([header, chunk]);
      const end = header.indexOf('\r\n\r\n');
      if (end === -1) return;
      for (const field of header.subarray(0, end).toString().split('\r\n')) {
        const at = field.indexOf(':');
        if (at < 0) continue;
        const key = field.slice(0, at), value = field.slice(at + 1).trim();
        if (key.toLowerCase() === 'status') response.statusCode = Number(value.split(' ')[0]);
        else response.setHeader(key, value);
      }
      headersSent = true;
      write(header.subarray(end + 4));
    });
    child.stdout.on('end', () => response.end());
    return child;
  }

  async function route(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? '/', gitSyncOrigin);
    const git = /^\/(alpha\/design-(?:a|b))\.git\/(info\/refs|git-(?:upload|receive)-pack)$/u.exec(url.pathname);
    if (git) {
      const supplied = Buffer.from(request.headers.authorization ?? '');
      const accepted = supplied.length === userPass().length && timingSafeEqual(supplied, userPass());
      traffic.push({ url: url.href, accepted });
      if (!accepted) {
        response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="fixture"' });
        response.end();
        return;
      }
      if (git[2] === 'git-receive-pack' && interruptedReceive) {
        const interruption = interruptedReceive;
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const body = Buffer.concat(chunks);
          if (!body.includes(' refs/heads/')) return serveGit(request, response, url, url.pathname, body);
          if (interruption.captured) return response.writeHead(503).end();
          interruption.captured = true;
          response.writeHead(200, { 'Content-Type': 'application/x-git-receive-pack-result', 'Content-Length': 8 });
          response.write('0004', () => response.destroy());
          if (await interruption.disposition) {
            const child = serveGit(request, response, url, url.pathname, body);
            const [code] = await once(child, 'close');
            if (code !== 0) throw new Error('Detached receive-pack failed');
          }
          interruption.complete();
        } catch (error) { interruption.fail(error); }
        return;
      }
      if (git[2] === 'git-receive-pack' || git[2] === 'git-upload-pack' && pauseUpload) {
        if (git[2] === 'git-receive-pack') await pauseReceive;
        else {
          const upload = pauseUpload;
          upload?.arrived();
          await upload?.wait;
        }
        if (response.destroyed) return;
      }
      return serveGit(request, response, url, url.pathname);
    }
    const send = (status: number, value: unknown) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (request.headers['private-token'] !== secret) return send(401, {});
    if (url.pathname === '/api/v4/user') return send(200, { username: 'queue-fixture' });
    if (url.pathname === '/api/v4/personal_access_tokens/self') return send(200, { scopes: ['api'] });
    const repository = (id: number) => {
      const defaultBranch = repos.get(id)?.defaultBranch;
      return { ...repoRecord(id), ...(defaultBranch !== undefined ? { default_branch: defaultBranch } : {}) };
    };
    if (url.pathname === '/api/v4/projects') return send(200, [repository(10), repository(20)]);
    const fileRoute = /^\/api\/v4\/projects\/(10|20)\/repository\/files\/([^/]+)\/raw$/u.exec(url.pathname);
    if (fileRoute?.[2]) {
      const repo = repos.get(Number(fileRoute[1]));
      const ref = url.searchParams.get('ref');
      const file = decodeURIComponent(fileRoute[2]);
      if (!repo || !ref || !/^[a-f0-9]{40}$/u.test(ref)) return send(404, {});
      metadataReads.push({ ref, file });
      const bytes = await run('git', ['show', ref + ':' + file], { cwd: repo.bare, env: fixtureEnv, encoding: 'buffer' })
        .then(({ stdout }) => stdout, () => undefined);
      return bytes ? response.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(bytes) : send(404, {});
    }
    const merge = /^\/api\/v4\/projects\/(10|20)\/repository\/merge_base$/u.exec(url.pathname);
    if (merge) {
      const repo = repos.get(Number(merge[1]));
      const refs = url.searchParams.getAll('refs[]');
      if (!repo || refs.length !== 2 || refs.some(ref => !/^[a-f0-9]{40}$/u.test(ref))) return send(404, {});
      const id = await gitFixtureCommand(repo.bare, 'merge-base', ...refs).catch(() => undefined);
      return id ? send(200, { id }) : send(404, {});
    }
    const tree = /^\/api\/v4\/projects\/(10|20)\/repository\/tree$/u.exec(url.pathname);
    if (tree) {
      const repo = repos.get(Number(tree[1]));
      const ref = url.searchParams.get('ref');
      if (!repo || !ref || !/^[a-f0-9]{40}$/u.test(ref)) return send(404, {});
      const listed = await gitFixtureCommand(repo.bare, 'ls-tree', '-rtz', '--full-tree', ref);
      const page = Number(url.searchParams.get('page') ?? '1');
      const size = Number(url.searchParams.get('per_page') ?? '100');
      const folder = url.searchParams.get('path');
      const recursive = url.searchParams.get('recursive') === 'true';
      const items = listed.split('\0').filter(Boolean).map(row => {
        const [metadata, file] = row.split('\t');
        const [mode, type, id] = metadata?.split(' ') ?? [];
        return { path: file, mode, type, id };
      }).filter(item => !folder || item.path && (recursive ? item.path.startsWith(folder + '/') : path.posix.dirname(item.path) === folder));
      if (folder && !items.length) return send(404, {});
      if (page * size < items.length) response.setHeader('X-Next-Page', String(page + 1));
      return send(200, items.slice((page - 1) * size, page * size));
    }
    const project = /^\/api\/v4\/projects\/(10|20)(?:\/repository\/branches(?:\/([^/]+))?)?$/u.exec(url.pathname);
    const id = Number(project?.[1]);
    const repo = repos.get(id);
    if (!project || !repo) return send(404, {});
    if (!url.pathname.includes('/branches')) return send(200, repository(id));
    const branches = await gitFixtureCommand(repo.bare, 'for-each-ref', '--format=%(objectname) %(refname:short)', 'refs/heads');
    const rows = branches.split('\n').filter(Boolean).map(line => {
      const [id, name] = line.split(' ');
      return { name, protected: protectedBranch, can_push: !protectedBranch, commit: { id } };
    });
    if (!project[2]) return send(200, rows);
    const selected = rows.find(row => row.name === decodeURIComponent(project[2] ?? ''));
    return selected ? send(200, selected) : send(404, {});
  }

  const server = createServer(rig.tls, (request, response) => {
    void route(request, response).catch(() => { if (!response.headersSent) response.writeHead(500); response.end(); });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No Git fixture address.');
  rig.map('git', gitSyncHost, 443, address.port);

  return {
    network: rig.network, port: address.port, traffic, metadataReads, directory, hiddenOutput,
    get uploadPackBytes() { return uploadPackBytes; },
    hideRepository(id: number) { repos.delete(id); },
    rotateToken(value: string) { secret = value; },
    protectBranch(protectedRef = true) { protectedBranch = protectedRef; },
    resumeNewPushes() { interruptedReceive = undefined; },
    interruptPush() {
      let decide: (apply: boolean) => void = () => {};
      let complete = () => {};
      let fail: (error: unknown) => void = () => {};
      const disposition = new Promise<boolean>(resolve => { decide = resolve; });
      const completed = new Promise<void>((resolve, reject) => { complete = resolve; fail = reject; });
      interruptedReceive = { captured: false, disposition, complete, fail };
      return (apply: boolean) => {
        if (interruptedReceive?.disposition === disposition) {
          if (!interruptedReceive.captured) complete();
          interruptedReceive = undefined;
        }
        decide(apply);
        return completed;
      };
    },
    pausePush() {
      let resume: (() => void) | undefined;
      pauseReceive = new Promise<void>(resolve => { resume = resolve; });
      return () => { resume?.(); pauseReceive = undefined; };
    },
    pauseFetch() {
      let arrived = () => {};
      let release = () => {};
      const started = new Promise<void>(resolve => { arrived = resolve; });
      pauseUpload = { arrived, wait: new Promise<void>(resolve => { release = resolve; }) };
      return { started, release: () => { pauseUpload = undefined; release(); } };
    },
    async seedEmpty(id: number, defaultBranch: string | null) {
      const repo = await prepare(id);
      await gitFixtureCommand(repo.bare, 'config', 'http.receivepack', 'true');
      repos.set(id, { ...repo, defaultBranch });
    },
    async advanceMain(id: number, file: string, contents: string | Uint8Array) {
      const repo = repos.get(id);
      if (!repo) throw new Error('Missing Git fixture repository');
      if (await gitFixtureCommand(repo.bare, 'for-each-ref', '--format=%(objectname)', 'refs/heads/main')) {
        await gitFixtureCommand(repo.checkout, 'fetch', repo.bare, 'main');
        await gitFixtureCommand(repo.checkout, 'merge', '--ff-only', 'FETCH_HEAD');
      }
      const target = path.join(repo.checkout, file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, contents);
      await gitFixtureCommand(repo.checkout, 'add', '--', file);
      await gitFixtureCommand(repo.checkout, 'commit', '-m', 'Advance fixture branch');
      await gitFixtureCommand(repo.bare, 'fetch', repo.checkout, 'refs/heads/main:refs/heads/main');
      return gitFixtureCommand(repo.bare, 'rev-parse', 'refs/heads/main');
    },
    async seedDirectory(id: number, source: string) {
      const { bare, checkout } = await prepare(id);
      await gitFixtureCommand(bare, 'config', 'http.receivepack', 'true');
      await gitFixtureCommand(checkout, 'commit', '--allow-empty', '-m', 'Prepare fixture history');
      await cp(source, checkout, { recursive: true });
      await gitFixtureCommand(checkout, 'add', '.');
      await gitFixtureCommand(checkout, 'commit', '-m', 'Seed Git import sources');
      await gitFixtureCommand(bare, 'fetch', checkout, 'refs/heads/main:refs/heads/main');
      await gitFixtureCommand(bare, 'branch', 'next/release', 'main');
      repos.set(id, { bare, checkout });
      return gitFixtureCommand(bare, 'rev-parse', 'refs/heads/main');
    },
    async seed(id: number, fixture: ExternalEditorFixture, project: ExternalEditorFixture['a'], subdir: string, mode: 'populated' | 'empty-directory' | 'empty-repository' = 'populated') {
      const { bare, checkout } = await prepare(id);
      await gitFixtureCommand(bare, 'config', 'http.receivepack', 'true');
      await writeFile(path.join(checkout, 'README.md'), 'Unrelated repository file');
      if (mode === 'populated') {
        const revision = await fixture.editor.workspace.revision(project.workingCopyId);
        for (const { path: file } of revision.files) {
          const target = path.join(checkout, subdir, file);
          await mkdir(path.dirname(target), { recursive: true });
          await copyFile(path.join(project.rootPath, file), target);
        }
      }
      if (mode !== 'empty-repository') {
        await gitFixtureCommand(checkout, 'add', '.');
        await gitFixtureCommand(checkout, 'commit', '-m', 'Seed portable source');
        await gitFixtureCommand(checkout, 'push', bare, 'main');
      }
      repos.set(id, { bare, checkout });
      const head = () => gitFixtureCommand(bare, 'rev-parse', 'refs/heads/main');
      const commit = async (file: string, value: string) => {
        await gitFixtureCommand(checkout, 'fetch', bare, 'main');
        await gitFixtureCommand(checkout, 'merge', '--ff-only', 'FETCH_HEAD');
        const target = path.join(checkout, file);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, value);
        await gitFixtureCommand(checkout, 'add', '--', file);
        await gitFixtureCommand(checkout, 'commit', '-m', 'Upstream change');
        await gitFixtureCommand(checkout, 'push', bare, 'main');
        return head();
      };
      const protect = async (enabled: boolean) => {
        const hooks = path.join(bare, 'hooks');
        await mkdir(hooks, { recursive: true });
        const hook = path.join(hooks, 'pre-receive');
        if (!enabled) return rm(hook, { force: true });
        await writeFile(hook, '#!/bin/sh\nprintf "%s\\n" "Protected branch cannot be updated" >&2\nexit 1\n', { mode: 0o700 });
      };
      return { bare, checkout, head, commit, protect, git: (...args: string[]) => gitFixtureCommand(bare, ...args) };
    },
    async close() {
      for (const child of children) child.kill();
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
      await rig.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

export async function bindGitFixture(fx: ExternalEditorFixture, project = fx.a, id = 10, subdir = 'design', createBranch = false) {
  const { headers } = await fx.session('admin');
  const profile = result(await fx.raw(externalIntegrationApi.profiles, headers, 'POST', {
    provider: 'gitlab', label: 'Queue Git ' + id, baseOrigin: gitSyncOrigin, secret: gitSyncSecret,
  }), gitProfileSchema);
  const bindingPath = externalIntegrationApi.binding(project.projectKey);
  const fields = { profileId: profile.id, repositoryId: String(id), repositoryPath: repoName(id), branch: 'main', subdir, ...(createBranch ? { createBranch: true } : {}) };
  const status = async () => result(await fx.raw(bindingPath, headers), gitBindingViewSchema);
  const selected = result(await fx.raw(bindingPath, { ...headers, ...matchVersion(1) }, 'PUT', fields), gitBindingViewSchema);
  return { fields, headers, bindingPath, version: selected.version, status,
    action: (name: string, body: object = {}) => fx.raw(bindingPath + '/' + name, { ...headers, ...matchVersion(selected.version) }, 'POST', body),
  };
}
