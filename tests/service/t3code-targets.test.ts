import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { keyOfTarget } from '../../src/shared/agent-dispatch.js';
import { T3CodeConnector } from '../../src/service/agent/t3code.js';
import type { TargetDiscoveryContext } from '../../src/service/agent/provider-contract.js';
import { alpha, beta, t3Fixture, type T3Fixture } from '../fixtures/t3code.js';

let directory: string;
let fake: T3Fixture;
let connector: T3CodeConnector;
let scope: TargetDiscoveryContext;

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 't3-targets-'));
  const root = path.join(directory, 'scope');
  await mkdir(root);
  fake = await t3Fixture(directory);
  connector = new T3CodeConnector({ env: fake.env, serviceRoot: directory, baseDir: fake.directory }, directory);
  scope = { root, session: 'synthetic', workingCopyId: 'copy', origin: 'http://localhost:4000', userAgent: 'Browser', hostEnabled: false };
});
afterEach(async () => rm(directory, { recursive: true, force: true }));

it('lists same-title threads by project cwd and resolves only the selected ID', async () => {
  const result = await connector.listTargets(scope);
  expect(result.provider).toMatchObject({ state: 'ready', version: '0.1.13' });
  expect(result.targets.map(({ target }) => [target.label, target.state])).toEqual([['Design review', 'ready'], ['Design review', 'busy']]);
  expect(result.targets[0]?.target.targetRef).not.toBe(result.targets[1]?.target.targetRef);
  const chosen = result.targets[1];
  if (!chosen) throw new Error('Missing fixture target');
  const resolved = await connector.resolveTarget(keyOfTarget(chosen.target), scope, chosen.identity);
  expect(resolved.target).toMatchObject({ branch: 'review-design', state: 'busy' });
  const commands = await fake.commands();
  expect(commands.filter(item => item.action === 'show').map(item => item.args.slice(0, 5)))
    .toEqual([['thread', 'show', beta, '--messages', '0']]);
  for (const item of commands) expect(await realpath(item.cwd)).toBe(await realpath(scope.root));
});

it.each([{ wrongListEnvelope: true }, { duplicates: true }, { listOverrides: { [beta]: { projectId: 'wrong-project' } } }])(
  'rejects invalid or mixed lists (%j)', async settings => {
    await fake.configure(settings);
    await expect(connector.listTargets(scope)).resolves.toMatchObject({ provider: { state: 'discovery_failed' }, targets: [] });
  });

it('explicitly binds an external catalog without running a global thread list', async () => {
  await fake.configure({ unbound: true });
  expect((await connector.listTargets(scope)).provider.state).toBe('project_unbound');
  const bound = await connector.bind(scope, alpha);
  expect(bound.target.project.match).toBe('bound');
  const result = await connector.listTargets({ ...scope, binding: bound.binding, selectedTarget: bound.target });
  expect(result.targets).toHaveLength(2);
  const projectIds = (await fake.commands()).filter(item => item.action === 'list' && item.args.includes('--project'));
  expect(projectIds[0]?.args).toContain('project-fixture');
  const changedInstance = new T3CodeConnector({ env: fake.env, serviceRoot: directory, baseDir: path.join(directory, 'other') }, directory);
  expect((await changedInstance.listTargets({ ...scope, binding: bound.binding })).provider.state).toBe('project_unbound');
});

it('checks creation, archive, worktree and project independently of the branch label', async () => {
  const { targets } = await connector.listTargets(scope);
  const chosen = targets[0];
  if (!chosen) throw new Error('Missing fixture target');
  const key = keyOfTarget(chosen.target);
  await fake.configure({ showOverrides: { [alpha]: { branch: 'new-branch', pendingRequestCount: 1 } } });
  expect((await connector.resolveTarget(key, scope, chosen.identity)).target).toMatchObject({ branch: 'new-branch', state: 'waiting-input' });
  await fake.configure({ showOverrides: { [alpha]: { archived: true } } });
  await expect(connector.resolveTarget(key, scope, chosen.identity)).rejects.toMatchObject({ code: 'target_unavailable' });
  await fake.configure({ showOverrides: { [alpha]: { projectId: 'wrong-project' } } });
  await expect(connector.resolveTarget(key, scope, chosen.identity)).rejects.toMatchObject({ code: 'target_changed' });
  await fake.configure({ listOverrides: { [alpha]: { createdAt: '2026-11-01T00:00:00.000Z' } },
    showOverrides: { [alpha]: { createdAt: '2026-11-01T00:00:00.000Z' } } });
  await expect(connector.resolveTarget(key, scope, chosen.identity)).rejects.toMatchObject({ code: 'target_changed' });
  const wrong = path.join(directory, 'other-worktree');
  await mkdir(wrong);
  await fake.configure({ showOverrides: { [alpha]: { worktreePath: wrong } } });
  await expect(connector.resolveTarget(key, scope, chosen.identity)).rejects.toMatchObject({ code: 'project_unbound' });
});
