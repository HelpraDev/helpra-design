import { afterEach, beforeEach, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { createService } from '../../src/service/index.js';
import { createDemoProject } from '../../src/project/index.js';
import { viewportSchema, type ChangeScope } from '../../src/contracts/common.js';
import type { ApplyChangesInput } from '../../src/contracts/project.js';
import type { SourceMutationGuard } from '../../src/project/workspace.types.js';
import { componentSchema } from '../../src/contracts/system.js';

let directory: string;
let service: Awaited<ReturnType<typeof createService>>;
let workingCopyId: string;
let revision: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'helpra-mutation-'));
  const root = path.join(directory, 'project');
  await createDemoProject(root);
  service = await createService({ stateDir: path.join(directory, 'state'), controlPort: 0, previewPort: 0 });
  const project = await service.workspace.openProject({ rootPath: root });
  workingCopyId = project.workingCopyId;
  revision = project.contentRevision;
});
afterEach(async () => { await service?.close(); if (directory) await rm(directory, { force: true, recursive: true }); });

const threadResult = z.object({ id: z.string(), threadVersion: z.number() });
async function call(name: string, input: unknown, agent = false): Promise<unknown> {
  const result = await service.operations.execute(name, input, { kind: agent ? 'agent' : 'human', trustedLocal: true });
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
}
async function comment(scope: ChangeScope, radius: number, artboardId = 'artboard-landing-desktop') {
  const render = z.object({ renderId: z.string(), contentRevision: z.string(), theme: z.enum(['light', 'dark']), scenario: z.string(), viewport: viewportSchema }).parse(await call('design_render', { workingCopyId, artboardId }));
  return threadResult.parse(await call('design_create_comment', { workingCopyId, target: { projectId: 'project-helpra-demo', artboardId, kind: 'region', rect: { x: 0, y: 0, width: 100, height: 100 } }, changeScope: scope, observed: { ...render, scroll: { x: 0, y: 0 } }, body: 'Use the stated shared radius.', requirements: [{ property: 'borderRadius', value: radius }] }));
}
async function input(scope: ChangeScope): Promise<ApplyChangesInput> {
  const file = await service.workspace.readFile(workingCopyId, 'components/button/button.css');
  return { workingCopyId, expectedRevision: revision, operationId: randomUUID(), changeScope: scope, changes: [{ path: file.path, expectedHash: file.hash, content: `${file.content}\n/* service change */\n` }] };
}
const primary: ChangeScope = { kind: 'variant', componentId: 'component-button', variant: 'primary' };

test('actual shared file scope blocks hidden conflict even when caller labels another variant', async () => {
  await comment(primary, 8);
  await comment(primary, 12, 'artboard-admin-desktop');
  const before = await service.workspace.readFile(workingCopyId, 'components/button/button.css');
  const result = await service.operations.execute('design_apply_changes', await input({ ...primary, variant: 'secondary' }), { kind: 'agent', trustedLocal: true });
  expect(result).toMatchObject({ ok: false, error: { code: 'requirement_conflict' } });
  expect(await service.workspace.readFile(workingCopyId, before.path)).toEqual(before);
  expect((await service.workspace.revision(workingCopyId)).contentRevision).toBe(revision);
});

test('base component changes include specialization requirements', async () => {
  await comment(primary, 8);
  await comment({ kind: 'variant', componentId: 'component-react-button', variant: 'primary' }, 12, 'artboard-admin-desktop');
  const result = await service.operations.execute('design_apply_changes', await input(primary), { kind: 'agent', trustedLocal: true });
  expect(result).toMatchObject({ ok: false, error: { code: 'requirement_conflict' } });
  const handoff = z.object({ conflicts: z.array(z.object({ property: z.string() })).min(1), impact: z.array(z.object({ artboardIds: z.array(z.string()).min(1) })).min(1) }).parse(await call('design_prepare_handoff', { workingCopyId, allOpen: true }));
  expect(handoff.conflicts[0]?.property).toBe('borderRadius');
});

test('ancestor variant conflicts with a descendant component-wide requirement', async () => {
  await comment(primary, 8);
  await comment({ kind: 'component', componentId: 'component-react-button' }, 12, 'artboard-admin-desktop');
  const result = await service.operations.execute('design_apply_changes', await input(primary), { kind: 'agent', trustedLocal: true });
  expect(result).toMatchObject({ ok: false, error: { code: 'requirement_conflict' } });
  expect((await service.workspace.revision(workingCopyId)).contentRevision).toBe(revision);
});

test('project constraints participate in narrower component comparisons', async () => {
  await comment(primary, 8);
  await comment({ kind: 'project' }, 12);
  const result = await service.operations.execute('design_apply_changes', await input(primary), { kind: 'agent', trustedLocal: true });
  expect(result).toMatchObject({ ok: false, error: { code: 'requirement_conflict' } });
});

test('shared visual conflicts do not block an unrelated canvas rename', async () => {
  await comment(primary, 8);
  await comment(primary, 12, 'artboard-landing-mobile');
  const result = await service.operations.execute('design_mutate_topology', { workingCopyId, expectedRevision: revision, operationId: randomUUID(), kind: 'rename', entity: 'canvas', id: 'canvas-admin', value: { name: 'Renamed administration' } }, { kind: 'agent', trustedLocal: true });
  expect(result.ok).toBe(true);
});

test('portable DTO redaction preserves arbitrary props and requirement dictionary keys', async () => {
  const file = await service.workspace.readFile(workingCopyId, 'components/button/component.json');
  const component = componentSchema.parse(JSON.parse(file.content));
  const primaryVariant = component.variants.primary;
  if (!primaryVariant) throw new Error('Demo primary variant is required.');
  primaryVariant.props = { ...primaryVariant.props, destination: '/settings', stateDir: 'ui-state' };
  await call('design_apply_changes', { workingCopyId, expectedRevision: revision, operationId: randomUUID(), changeScope: { kind: 'component', componentId: component.id }, changes: [{ path: file.path, expectedHash: file.hash, content: JSON.stringify(component) }] }, true);
  const result = z.object({ components: z.array(componentSchema) }).parse(await call('design_get_system', { workingCopyId }));
  expect(result.components.find((item) => item.id === component.id)?.variants.primary?.props).toMatchObject({ destination: '/settings', stateDir: 'ui-state' });
  const thread = await comment(primary, 8);
  const requirementValue = { destination: 'settings', rootPath: 'relative-value', gitRoot: 'design' };
  const reply = z.object({ requirements: z.array(z.object({ value: z.unknown() })) }).parse(await call('design_reply_comment', { workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion, body: 'Keep this structured value intact.', requirements: [{ property: 'navigation', value: requirementValue }] }));
  expect(reply.requirements[0]?.value).toEqual(requirementValue);
});

test('existing annotations flag includes persisted comment rectangles in actual capture', async () => {
  const thread = await comment(primary, 8);
  const capture = z.object({ annotations: z.array(z.object({ threadId: z.string(), threadVersion: z.number(), label: z.string(), rect: z.object({ width: z.number() }) })).min(1) }).parse(await call('design_screenshot_artboard', { workingCopyId, artboardId: 'artboard-landing-desktop', annotations: true }));
  expect(capture.annotations[0]).toMatchObject({ threadId: thread.id, threadVersion: thread.threadVersion, label: '1', rect: { width: 100 } });
});

test('source commit briefly serializes a concurrent reply and preserves its later version', async () => {
  const thread = await comment(primary, 8);
  const guard = Reflect.get(service.workspace, 'mutationGuard') as SourceMutationGuard;
  let reached!: () => void, proceed!: () => void;
  const atCommit = new Promise<void>((resolve) => { reached = resolve; });
  const canCommit = new Promise<void>((resolve) => { proceed = resolve; });
  service.workspace.setMutationGuard(async (value) => { const release = await guard(value); reached(); await canCommit; return release; });
  const edit = await input(primary);
  edit.threadRefs = [{ threadId: thread.id, threadVersion: thread.threadVersion }];
  const source = call('design_apply_changes', edit, true);
  await atCommit;
  let replied = false;
  const reply = call('design_reply_comment', { workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion, body: 'New requirement after this commit.', requirements: [{ property: 'borderRadius', value: 12 }] }).then((value) => { replied = true; return value; });
  await new Promise((resolve) => setImmediate(resolve));
  expect(replied).toBe(false);
  proceed();
  const receipt = await source;
  const updated = threadResult.parse(await reply);
  expect(updated.threadVersion).toBe(thread.threadVersion + 1);
  // A no-write replay returns the original receipt even after independent discussion changes.
  expect(await call('design_apply_changes', edit, true)).toEqual(receipt);
  service.workspace.setMutationGuard(guard);
});

test('inspection of a saved render keeps its original source revision', async () => {
  const rendered = z.object({ renderId: z.string(), contentRevision: z.string() }).parse(await call('design_render', { workingCopyId, artboardId: 'artboard-landing-desktop' }));
  const inner = z.object({ nodeId: z.string(), mappingStatus: z.string(), componentMapping: z.string(), confirmedAncestorNodeId: z.string(), component: z.object({ id: z.string() }) }).parse(await call('design_inspect', { workingCopyId, artboardId: 'artboard-landing-desktop', renderId: rendered.renderId, nodeId: 'hero-primary-control' }));
  expect(inner).toMatchObject({ nodeId: 'hero-primary-control', mappingStatus: 'nearest-component', componentMapping: 'verified', confirmedAncestorNodeId: 'hero-primary', component: { id: 'component-button' } });
  const file = await service.workspace.readFile(workingCopyId, 'src/landing.html');
  await call('design_apply_changes', { workingCopyId, operationId: randomUUID(), expectedRevision: revision, changeScope: { kind: 'project' }, changes: [{ path: file.path, expectedHash: file.hash, content: file.content.replace('hero-title', 'hero-title-new') }] }, true);
  const inspected = z.object({ contentRevision: z.string(), dom: z.object({ contentRevision: z.string() }) }).parse(await call('design_inspect', { workingCopyId, artboardId: 'artboard-landing-desktop', renderId: rendered.renderId, nodeId: 'hero-title' }));
  expect(inspected.contentRevision).toBe(rendered.contentRevision);
  expect(inspected.dom.contentRevision).toBe(rendered.contentRevision);
});
