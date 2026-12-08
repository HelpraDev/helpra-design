import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { hashBytes } from '../../src/project/paths.js';
import { artboardSchema } from '../../src/contracts/project.js';
import { externalIntegrationApi } from '../../src/contracts/external-integrations.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { bindGitFixture, externalSyncProvider, gitSyncSecret } from '../fixtures/external-sync-git.js';
import { externalMcp } from '../fixtures/external-mcp.js';
import { errorCode, matchVersion } from '../fixtures/external-account.js';

const boardDirectory = 'canvases/landing/pages/main/artboards';
const desktopDescriptor = boardDirectory + '/desktop/artboard.json';
const mobileDescriptor = boardDirectory + '/mobile/artboard.json';

async function usingGit(run: (fx: Awaited<ReturnType<typeof externalEditorFixture>>, provider: Awaited<ReturnType<typeof externalSyncProvider>>) => Promise<void>) {
  const provider = await externalSyncProvider();
  try {
    const fx = await externalEditorFixture({ integrationNetwork: provider.network });
    try { await run(fx, provider); }
    finally { await fx.close(); }
  } finally { await provider.close(); }
}

async function firstScreen(fx: Awaited<ReturnType<typeof externalEditorFixture>>, copy = fx.a.workingCopyId) {
  const project = await fx.editor.workspace.revision(copy);
  const screen = project.files.find(file => file.path.endsWith('.html'));
  if (!screen) throw new Error('Fixture has no HTML source.');
  return screen;
}

describe('external Git source synchronization', () => {
  test('pushes exact frozen source deltas FIFO on two repositories from HTTP and MCP', async () => usingGit(async (fx, provider) => {
    const alpha = await provider.seed(10, fx, fx.a, 'design');
    const beta = await provider.seed(20, fx, fx.b, 'second');
    const [binding, other] = await Promise.all([bindGitFixture(fx), bindGitFixture(fx, fx.b, 20, 'second')]);
    const auth = await fx.session('designer');
    const client = await fx.session('client');
    const mcp = await externalMcp(fx, 'designer');
    const a0 = await alpha.head();
    const b0 = await beta.head();
    const screen = await firstScreen(fx);
    const revision = (await fx.editor.workspace.revision(fx.a.workingCopyId)).contentRevision;
    const bytes = await readFile(path.join(fx.a.rootPath, screen.path), 'utf8');
    const first = bytes + '\n<!-- HTTP edit -->';
    const second = first + '\n<!-- MCP edit -->';
    const hold = provider.pausePush();
    try {
      for (const file of ['cache/renderer.json', '.system/review/approval.json', 'review/sessions.json']) {
        const target = path.join(fx.a.rootPath, file);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, 'operational-fixture');
      }
      const http = { workingCopyId: fx.a.workingCopyId, expectedRevision: revision, operationId: 'first-source', changeScope: { kind: 'project' },
        changes: [{ path: screen.path, expectedHash: screen.hash, content: first }] };
      expect((await fx.op('design_apply_changes', http, client.headers)).status).toBe(403);
      const saved = await fx.success('design_apply_changes', http, auth.headers);
      const result = await mcp.call('design_apply_changes', { ...http, operationId: 'second-source', expectedRevision: saved.contentRevision,
        changes: [{ path: screen.path, expectedHash: hashBytes(first), content: second }] });
      expect(result).toMatchObject({ ok: true });
      expect(await fx.success('design_apply_changes', http, auth.headers)).toEqual(saved);
      expect(errorCode(await fx.op('design_apply_changes', { ...http, changes: [{ ...http.changes[0], content: 'different' }] }, auth.headers)))
        .toBe('operation_conflict');
      await expect.poll(() => binding.status().then(view => view.binding?.pending)).toBe(2);
      const secondScreen = await firstScreen(fx, fx.b.workingCopyId);
      const copyB = await fx.editor.workspace.revision(fx.b.workingCopyId);
      const otherBytes = await readFile(path.join(fx.b.rootPath, secondScreen.path), 'utf8') + '\n<!-- Admin edit -->';
      await fx.success('design_apply_changes', { ...http, workingCopyId: fx.b.workingCopyId, expectedRevision: copyB.contentRevision,
        changes: [{ path: secondScreen.path, expectedHash: secondScreen.hash, content: otherBytes }] }, binding.headers);
      const status = await fx.raw(externalIntegrationApi.status(fx.a.projectKey), auth.headers);
      expect(status.body).not.toMatch(/projectKey|profileId|repositoryPath|baseOrigin|expectedRemoteOid/);
      expect((await fx.raw(externalIntegrationApi.status(fx.b.projectKey), auth.headers)).status).toBe(404);
      expect(errorCode(await fx.raw(binding.bindingPath, { ...binding.headers, ...matchVersion(binding.version) }, 'PUT', {
        ...binding.fields, subdir: 'different',
      }))).toBe('git_binding_conflict');
      expect((await fx.raw(binding.bindingPath, { ...binding.headers, ...matchVersion(binding.version) }, 'DELETE', {})).status).toBe(409);
      hold();
      await expect.poll(async () => (await binding.status()).binding?.sync, { timeout: 15_000 }).toBe('synced');
      await expect.poll(async () => (await other.status()).binding?.sync, { timeout: 15_000 }).toBe('synced');
      const commits = (await alpha.git('rev-list', '--reverse', a0 + '..main')).split('\n');
      expect(commits).toHaveLength(2);
      for (const [index, commit] of commits.entries()) {
        expect(await alpha.git('rev-parse', commit + '^')).toBe(index === 0 ? a0 : commits[index - 1]);
        expect(await alpha.git('diff-tree', '--no-commit-id', '--name-only', '-r', commit)).toBe('design/' + screen.path);
        expect(await alpha.git('show', commit + ':design/' + screen.path)).toBe(index === 0 ? first : second);
        expect(await alpha.git('show', '-s', '--format=%an', commit)).toBe('designer');
      }
      expect(await beta.git('rev-list', '--count', b0 + '..main')).toBe('1');
      expect(await beta.git('show', 'main:second/' + secondScreen.path)).toBe(otherBytes);
      expect((await binding.status()).binding?.lastCommitOid).toBe(commits[1]);
      expect(provider.traffic.some(entry => entry.accepted)).toBe(true);
      for (const entry of provider.traffic) expect(entry.url).not.toContain(gitSyncSecret);
      for (const repo of [alpha, beta]) {
        expect(await repo.git('log', '-p', '--all')).not.toContain(gitSyncSecret);
        expect(await readFile(path.join(repo.bare, 'config'), 'utf8')).not.toContain(gitSyncSecret);
      }
      expect(provider.hiddenOutput.join('\n')).not.toContain(gitSyncSecret);
    } finally { hold(); mcp.revoke(); }
  }));

  test('retains locally saved work on a divergent or protected branch and retries by explicit Admin action', async () => usingGit(async (fx, provider) => {
    const remote = await provider.seed(10, fx, fx.a, 'design');
    const binding = await bindGitFixture(fx);
    const initial = await remote.head();
    const upstream = await remote.commit('upstream/readme.md', 'Outside the bound source directory');
    const copy = fx.a.workingCopyId;
    const screen = await firstScreen(fx);
    const body = await readFile(path.join(fx.a.rootPath, screen.path), 'utf8') + '\n<!-- Keep me -->';
    const designer = await fx.session('designer');
    const saved = await fx.success('design_apply_changes', { workingCopyId: copy, operationId: 'remote-ahead', expectedRevision: fx.a.contentRevision,
      changeScope: { kind: 'project' }, changes: [{ path: screen.path, expectedHash: screen.hash, content: body }],
    }, designer.headers);
    await expect.poll(() => binding.status().then(value => value.binding?.errorCode), { timeout: 15_000 }).toBe('git_non_fast_forward_conflict');
    expect(await remote.head()).toBe(upstream);
    expect(await readFile(path.join(fx.a.rootPath, screen.path), 'utf8')).toBe(body);
    expect((await fx.raw(binding.bindingPath + '/retry', { ...designer.headers, ...matchVersion(binding.version) }, 'POST', {})).status).toBe(403);
    await remote.protect(true);
    expect((await binding.action('pull', { expectedRevision: saved.contentRevision })).status).toBe(200);
    await expect.poll(() => binding.status().then(value => value.binding?.errorCode), { timeout: 15_000 }).toBe('git_branch_protected');
    expect(await remote.head()).toBe(upstream);
    expect((await binding.status()).binding?.pending).toBe(1);
    await remote.protect(false);
    expect((await binding.action('retry')).status).toBe(200);
    await expect.poll(() => binding.status().then(value => value.binding?.sync), { timeout: 15_000 }).toBe('synced');
    expect(await remote.git('rev-list', '--count', initial + '..main')).toBe('2');
    expect(await remote.git('rev-parse', 'main^')).toBe(upstream);
    expect(await remote.git('show', 'main:design/' + screen.path)).toBe(body);

    const incoming = body + '\n<!-- Verified upstream change -->';
    const incomingOid = await remote.commit('design/' + screen.path, incoming);
    expect((await binding.action('pull', { expectedRevision: saved.contentRevision })).status).toBe(200);
    expect(await readFile(path.join(fx.a.rootPath, screen.path), 'utf8')).toBe(incoming);
    expect((await binding.status()).binding?.lastCommitOid).toBe(incomingOid);
    expect(await remote.git('rev-list', '--count', initial + '..main')).toBe('3');
  }));
});

test.each(['empty-directory', 'empty-repository'] as const)('explicitly seeds an %s before sending already queued edits', async mode => usingGit(async (fx, provider) => {
  const remote = await provider.seed(10, fx, fx.a, 'design', mode);
  const createsBranch = mode === 'empty-repository';
  const binding = await bindGitFixture(fx, fx.a, 10, 'design', createsBranch);
  const initial = createsBranch ? null : await remote.head();
  const file = await firstScreen(fx);
  const before = await readFile(path.join(fx.a.rootPath, file.path), 'utf8');
  const after = before + '\n<!-- Saved ahead of first sync -->';
  const designer = await fx.session('designer');
  const saved = await fx.success('design_apply_changes', {
    workingCopyId: fx.a.workingCopyId, operationId: 'saved-before-initialization', expectedRevision: fx.a.contentRevision,
    changeScope: { kind: 'project' }, changes: [{ path: file.path, content: after, expectedHash: file.hash }],
  }, designer.headers);
  await expect.poll(async () => (await binding.status()).binding?.errorCode, { timeout: 15_000 }).toBe('git_baseline_conflict');
  if (initial) expect(await remote.head()).toBe(initial);
  else expect(await remote.git('for-each-ref', '--format=%(refname)')).toBe('');
  expect((await binding.action('publish', { expectedRevision: saved.contentRevision })).status).toBe(200);
  await expect.poll(async () => (await binding.status()).binding?.sync, { timeout: 20_000 }).toBe('synced');
  expect(await remote.git('rev-list', '--count', initial ? initial + '..main' : 'main')).toBe('2');
  expect(await remote.git('show', 'main^:design/' + file.path)).toBe(before.trimEnd());
  expect(await remote.git('show', 'main:design/' + file.path)).toBe(after);
  expect(await remote.git('diff-tree', '--no-commit-id', '--name-only', '-r', 'main')).toBe('design/' + file.path);
}));

test('first publish strips approval from attached and unreferenced artboards', async () => usingGit(async (fx, provider) => {
  const root = fx.a.rootPath;
  const board = artboardSchema.parse(JSON.parse(await readFile(path.join(root, desktopDescriptor), 'utf8')) as unknown);
  const approval = { status: 'approved', updatedAt: '2026-01-01T00:00:00.000Z', note: 'Local approval only' };
  const orphan = boardDirectory + '/orphan/artboard.json';
  await mkdir(path.dirname(path.join(root, orphan)), { recursive: true });
  await writeFile(path.join(root, orphan), JSON.stringify({ ...board, id: 'artboard-orphan', approval }));
  await writeFile(path.join(root, desktopDescriptor), JSON.stringify({ ...board, approval }));

  const remote = await provider.seed(10, fx, fx.a, 'design', 'empty-repository');
  const binding = await bindGitFixture(fx, fx.a, 10, 'design', true);
  const revision = await fx.editor.workspace.revision(fx.a.workingCopyId);
  expect(revision.files.map(file => file.path)).toContain(orphan);
  expect((await binding.action('publish', { expectedRevision: revision.contentRevision })).status).toBe(200);
  await expect.poll(async () => (await binding.status()).binding?.sync, { timeout: 10_000 }).toBe('synced');
  expect(await remote.git('show', 'main:design/' + orphan)).not.toContain('approval');
  expect(await remote.git('show', 'main:design/' + desktopDescriptor)).not.toContain('approval');
  expect(await readFile(path.join(root, orphan), 'utf8')).toContain(approval.note);
}));

test('publishes and pulls a scenario JSON fixture while sanitizing a detached descriptor by schema', async () => usingGit(async (fx, provider) => {
  const root = fx.a.rootPath;
  const board = artboardSchema.parse(JSON.parse(await readFile(path.join(root, desktopDescriptor), 'utf8')) as unknown);
  const fixturePath = 'src/page.json';
  const fixture = JSON.stringify({ state: 'example', approval: 'Example scenario data' });
  const detached = 'src/screen-meta.json';
  const approval = { status: 'approved', updatedAt: '2026-01-01T00:00:00.000Z', note: 'Keep this note local' };
  await writeFile(path.join(root, fixturePath), fixture);
  await writeFile(path.join(root, desktopDescriptor), JSON.stringify({ ...board, scenario: { ...board.scenario, fixturePath } }));
  await writeFile(path.join(root, detached), JSON.stringify({ ...board, id: 'artboard-detached', approval }));

  const remote = await provider.seed(10, fx, fx.a, 'design', 'empty-repository');
  const binding = await bindGitFixture(fx, fx.a, 10, 'design', true);
  const { contentRevision } = await fx.editor.workspace.revision(fx.a.workingCopyId);
  expect((await binding.action('publish', { expectedRevision: contentRevision })).status).toBe(200);
  await expect.poll(async () => (await binding.status()).binding?.sync, { timeout: 10_000 }).toBe('synced');
  expect.soft(await remote.git('show', 'main:design/' + detached)).not.toContain('approval');
  expect((await binding.action('pull', { expectedRevision: contentRevision })).status).toBe(200);
  expect(await remote.git('show', 'main:design/' + fixturePath)).toBe(fixture);
  expect(await readFile(path.join(root, detached), 'utf8')).toContain(approval.note);
  expect((await fx.editor.workspace.revision(fx.a.workingCopyId)).contentRevision).toBe(contentRevision);
}));

test('acknowledges a newly added local CSS file already present at the bound Git SHA', async () => usingGit(async (fx, provider) => {
  const remote = await provider.seed(10, fx, fx.a, 'design');
  const file = 'src/identical.css';
  const content = '.identical { color: red; }';
  const screen = await firstScreen(fx);
  const edited = await readFile(path.join(fx.a.rootPath, screen.path), 'utf8') + '\n<!-- Already in Git -->';
  await remote.commit('design/' + screen.path, edited);
  const head = await remote.commit('design/' + file, content);
  const binding = await bindGitFixture(fx);
  const { headers } = await fx.session('designer');
  const workingCopyId = fx.a.workingCopyId;
  const saved = await fx.success('design_apply_changes', { workingCopyId, expectedRevision: fx.a.contentRevision,
    operationId: 'already-present-css', changeScope: { kind: 'project' },
    changes: [{ path: file, expectedHash: null, content }, { path: screen.path, expectedHash: screen.hash, content: edited }],
  }, headers);

  await expect.poll(async () => (await binding.status()).binding, { timeout: 10_000 })
    .toMatchObject({ sync: 'synced', pending: 0, lastCommitOid: head, errorCode: null });
  expect(await remote.head()).toBe(head);
  expect(provider.traffic.some(entry => entry.accepted && entry.url.endsWith('/git-receive-pack'))).toBe(false);
  expect((await fx.editor.workspace.revision(workingCopyId)).contentRevision).toBe(saved.contentRevision);
}));

test('an identical Git delta advances the FIFO and only changed paths enter the next commit', async () => usingGit(async (fx, provider) => {
  const remote = await provider.seed(10, fx, fx.a, 'design');
  const initial = await remote.head();
  const formatted = await Promise.all([desktopDescriptor, mobileDescriptor].map(async file => {
    const filename = path.join(fx.a.rootPath, file);
    const content = await readFile(filename, 'utf8');
    const compact = JSON.stringify(JSON.parse(content) as unknown);
    expect(compact).not.toBe(content);
    await writeFile(filename, compact);
    return { path: file, content, expectedHash: hashBytes(compact) };
  }));
  const binding = await bindGitFixture(fx);
  const { headers } = await fx.session('designer');
  const workingCopyId = fx.a.workingCopyId;
  const before = await fx.editor.workspace.revision(workingCopyId);
  const screen = await firstScreen(fx);
  const content = await readFile(path.join(fx.a.rootPath, screen.path), 'utf8') + '\n<!-- Actual source change -->';
  const release = provider.pausePush();
  try {
    const first = await fx.success('design_apply_changes', {
      workingCopyId, expectedRevision: before.contentRevision, changeScope: { kind: 'project' },
      operationId: 'already-in-git', changes: formatted.slice(0, 1),
    }, headers);
    expect(first.contentRevision).not.toBe(before.contentRevision);
    await fx.success('design_apply_changes', {
      workingCopyId, expectedRevision: first.contentRevision, changeScope: { kind: 'project' },
      operationId: 'mixed-git-delta', changes: [...formatted.slice(1), { path: screen.path, expectedHash: screen.hash, content }],
    }, headers);
    await expect.poll(async () => (await binding.status()).binding?.lastCommitOid, { timeout: 10_000 }).toBe(initial);
    expect(await remote.head()).toBe(initial);
  } finally { release(); }
  await expect.poll(async () => (await binding.status()).binding, { timeout: 10_000 })
    .toMatchObject({ sync: 'synced', pending: 0, errorCode: null });
  expect(await remote.git('rev-list', '--count', initial + '..main')).toBe('1');
  expect(await remote.git('diff-tree', '--no-commit-id', '--name-only', '-r', 'main')).toBe('design/' + screen.path);
  expect(await remote.git('show', 'main:design/' + screen.path)).toBe(content);
  expect(provider.traffic.filter(entry => entry.accepted && entry.url.endsWith('/git-receive-pack'))).toHaveLength(1);
}));

test('checks the exact remote head again when another author wins the receive race', async () => usingGit(async (fx, provider) => {
  const remote = await provider.seed(10, fx, fx.a, 'design');
  const binding = await bindGitFixture(fx);
  const release = provider.pausePush();
  try {
    const file = await firstScreen(fx);
    const designer = await fx.session('designer');
    const content = 'Local saved content.';
    const saved = await fx.success('design_apply_changes', {
      workingCopyId: fx.a.workingCopyId, expectedRevision: fx.a.contentRevision, changeScope: { kind: 'project' },
      operationId: 'race-edit', changes: [{ path: file.path, content, expectedHash: file.hash }],
    }, designer.headers);
    await expect.poll(() => provider.traffic.some(entry => entry.accepted && entry.url.endsWith('/git-receive-pack')), { timeout: 15_000 }).toBe(true);
    const competingOid = await remote.commit('unrelated.md', 'Faster upstream author');
    release();
    await expect.poll(async () => (await binding.status()).binding?.errorCode, { timeout: 15_000 }).toBe('git_non_fast_forward_conflict');
    expect(await remote.head()).toBe(competingOid);
    expect((await fx.editor.workspace.revision(fx.a.workingCopyId)).contentRevision).toBe(saved.contentRevision);
  } finally { release(); }
}));
