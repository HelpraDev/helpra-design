import { afterAll, beforeAll, expect, test } from 'vitest';
import { cp, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { createService } from '../../src/service/index.js';
import { createDemoProject } from '../../src/project/index.js';
import { createServiceClient } from '../../src/service/client.js';
import { operationSchemas, type CommentEvidenceResult } from '../../src/contracts/operations.js';
import type { ApplyChangesInput } from '../../src/contracts/project.js';

let directory: string;
let service: Awaited<ReturnType<typeof createService>>;
let workingCopyId: string;
let threadId: string;
let beforeRevision: string;
let afterRevision: string;
let validationId: string;
let evidence: CommentEvidenceResult;
let client: ReturnType<typeof createServiceClient>;
const longPaths = Array.from({ length: 4 }, (_, index) => `src/${'long-segment-'.repeat(14)}/${'nested-segment-'.repeat(14)}/${'deep-segment-'.repeat(14)}/${'final-segment-'.repeat(14)}/evidence-${index}.txt`);
beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'helpra-evidence-'));
  const root = path.join(directory, 'project');
  await createDemoProject(root);
  await writeFile(path.join(root, 'src/evidence-old.txt'), 'before text\n');
  service = await createService({ stateDir: path.join(directory, 'state'), controlPort: 0, previewPort: 0 });
  const project = await service.workspace.openProject({ rootPath: root });
  workingCopyId = project.workingCopyId; beforeRevision = project.contentRevision;
  client = createServiceClient({ origin: service.controlOrigin, token: service.agentToken, expectedActor: 'agent' });
  const human = { kind: 'human' as const, trustedLocal: true }, agent = { kind: 'agent' as const, trustedLocal: true };
  const rendered = await service.operations.execute('design_render', { workingCopyId, artboardId: 'artboard-landing-desktop' }, human);
  if (!rendered.ok) throw new Error('Evidence fixture render failed.');
  const { renderId, contentRevision, theme, scenario, viewport } = rendered.data;
  const created = await service.operations.execute('design_create_comment', { workingCopyId, target: { projectId: project.projectId, artboardId: 'artboard-landing-desktop', kind: 'region', rect: { x: 0, y: 0, width: 80, height: 80 } }, changeScope: { kind: 'artboard', artboardId: 'artboard-landing-desktop' }, observed: { renderId, contentRevision, theme, scenario, viewport, scroll: { x: 0, y: 0 } }, body: 'Make the stated source change.' }, human);
  if (!created.ok) throw new Error('Evidence fixture discussion failed.');
  threadId = created.data.id;
  const old = await service.workspace.readFile(workingCopyId, 'src/evidence-old.txt');
  const changes: ApplyChangesInput['changes'] = [{ path: old.path, expectedHash: old.hash, content: null }, { path: 'src/evidence-new.txt', expectedHash: null, content: 'after text\n' }, ...longPaths.map((path, index) => ({ path, expectedHash: null, content: `long-path source ${index}` }))];
  const changed = await service.operations.execute('design_apply_changes', { workingCopyId, operationId: randomUUID(), expectedRevision: beforeRevision, changeScope: { kind: 'project' }, changes }, agent);
  if (!changed.ok) throw new Error(`Evidence fixture source mutation failed: ${changed.error.code}.`);
  afterRevision = changed.data.contentRevision;
  const validated = await service.operations.execute('design_validate', { workingCopyId, contentRevision: afterRevision, scope: { kind: 'artboard', artboardId: 'artboard-landing-desktop' }, artboardIds: ['artboard-landing-desktop'], visual: true }, agent);
  if (!validated.ok) throw new Error('Evidence fixture validation failed.');
  validationId = validated.data.id;
  const addressed = await service.operations.execute('design_mark_addressed', { workingCopyId, threadId, expectedThreadVersion: created.data.threadVersion, contentRevision: afterRevision, validationId, captureIds: validated.data.captureIds, summary: 'Applied source change and captured the target.', limitations: ['Structural rule readiness remains a declared limit.'] }, agent);
  if (!addressed.ok) throw new Error(`Evidence fixture addressed failed: ${addressed.error.code}.`);
  expect(addressed.data.addressed?.visualComparison).toMatchObject({ threadId, originalAvailable: false, currentAvailable: true, anchorResolved: true, viewModes: [], warningCode: 'missing_original_snapshot' });
}, 30_000);
afterAll(async () => { await service?.close(); if (directory) await rm(directory, { recursive: true, force: true }); });

test('schema rejects unknown keys and unsafe evidence path selection', () => {
  expect(operationSchemas.design_get_comment_evidence.safeParse({ workingCopyId: 'wc-test', threadId: 'thread-test', actor: 'human' }).success).toBe(false);
  expect(operationSchemas.design_get_comment_evidence.safeParse({ workingCopyId: 'wc-test', threadId: 'thread-test', paths: ['../secret'] }).success).toBe(false);
});

test('HTTP returns actual persisted checks and paginated immutable snapshot hashes', async () => {
  const result = await client.execute('design_get_comment_evidence', { workingCopyId, threadId, limit: 1 });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('Comment evidence read failed.');
  evidence = result.data;
  expect(evidence).toMatchObject({ observedRevision: beforeRevision, addressedRevision: afterRevision, diffStatus: 'available', total: 6, validation: { id: validationId, contentRevision: afterRevision } });
  expect(evidence.validation?.checks.map((check) => check.name)).toContain('visual');
  expect(evidence.diff).toHaveLength(1);
  expect(evidence.diff[0]?.beforeContent).toBeUndefined();
  expect(evidence.nextCursor).toBeDefined();
  const paths = evidence.diff.map((diff) => diff.path);
  let cursor = evidence.nextCursor;
  while (cursor) {
    const next = await client.execute('design_get_comment_evidence', { workingCopyId, threadId, limit: 1, cursor });
    if (!next.ok) throw new Error('Comment evidence pagination failed.');
    paths.push(...next.data.diff.map((diff) => diff.path)); cursor = next.data.nextCursor;
  }
  expect(paths.sort()).toEqual(['src/evidence-new.txt', 'src/evidence-old.txt', ...longPaths].sort());
  const files = await client.execute('design_get_comment_evidence', { workingCopyId, threadId, paths: ['src/evidence-old.txt', 'src/evidence-new.txt'] });
  if (!files.ok) throw new Error('Comment evidence source read failed.');
  expect(files.data.diff.find((diff) => diff.path.endsWith('old.txt'))).toMatchObject({ beforeContent: 'before text\n', afterHash: null });
  expect(files.data.diff.find((diff) => diff.path.endsWith('new.txt'))).toMatchObject({ beforeHash: null, afterContent: 'after text\n' });
  expect(JSON.stringify(files.data)).not.toContain(directory);
  const currentPath = path.join(directory, 'project/src/evidence-new.txt');
  try {
    await writeFile(currentPath, 'later external source text\n');
    const historical = await client.execute('design_get_comment_evidence', { workingCopyId, threadId, paths: ['src/evidence-new.txt'] });
    expect(historical).toMatchObject({ ok: true, data: { addressedRevision: afterRevision, diff: [{ afterContent: 'after text\n' }] } });
  } finally { await writeFile(currentPath, 'after text\n'); }
});

test('long valid path selections keep complete pagination within the cursor limit', async () => {
  let cursor: string | undefined;
  const found: string[] = [];
  do {
    const result = await client.execute('design_get_comment_evidence', { workingCopyId, threadId, paths: longPaths, limit: 1, ...(cursor ? { cursor } : {}) });
    if (!result.ok) throw new Error('Long-path evidence pagination failed.');
    found.push(...result.data.diff.map((diff) => diff.path));
    cursor = result.data.nextCursor;
    if (cursor) expect(cursor.length).toBeLessThanOrEqual(4096);
  } while (cursor);
  expect(found.sort()).toEqual([...longPaths].sort());
});

test('MCP exposes the identical readonly operation and cannot request review internals', async () => {
  const mcp = new Client({ name: 'evidence-test', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', 'src/service/stdio.ts'], cwd: process.cwd(), env: { PATH: process.env.PATH ?? '', DESIGN_CONTROL_ORIGIN: service.controlOrigin, DESIGN_AGENT_TOKEN: service.agentToken }, stderr: 'pipe' });
  try {
    await mcp.connect(transport);
    const tools = await mcp.listTools();
    expect(tools.tools.some((tool) => tool.name === 'design_get_comment_evidence')).toBe(true);
    const result = z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })) }).parse(await mcp.callTool({ name: 'design_get_comment_evidence', arguments: { workingCopyId, threadId, limit: 1 } }));
    expect(JSON.parse(result.content[0]?.text ?? '{}')).toEqual({ ok: true, data: { ...evidence, nextCursor: expect.any(String) } });
    const invalid = await client.execute('design_get_comment_evidence', { workingCopyId, threadId, paths: ['.system/review/threads/thread.json'] });
    expect(invalid).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect((await service.workspace.revision(workingCopyId)).contentRevision).toBe(afterRevision);
  } finally { await mcp.close(); }
});

test('a copied working copy cannot reuse another copy evidence cursor', async () => {
  const copiedRoot = path.join(directory, 'copied-project');
  await cp(path.join(directory, 'project'), copiedRoot, { recursive: true });
  const copied = await service.workspace.openProject({ rootPath: copiedRoot });
  expect(copied.workingCopyId).not.toBe(workingCopyId);
  const result = await client.execute('design_get_comment_evidence', { workingCopyId: copied.workingCopyId, threadId, cursor: evidence.nextCursor });
  expect(result).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
});

test('missing current addressed history stays unavailable and is never reconstructed by a read', async () => {
  const saved = path.join(directory, 'project/.system/history', afterRevision.slice(7));
  const backup = path.join(directory, 'saved-addressed-history');
  await rename(saved, backup);
  try {
    const result = await client.execute('design_get_comment_evidence', { workingCopyId, threadId, paths: ['src/evidence-new.txt'] });
    expect(result).toMatchObject({ ok: true, data: { diffStatus: 'unavailable', diff: [], validation: { id: validationId }, coverage: { complete: false, unknown: 1 }, warnings: expect.arrayContaining([expect.objectContaining({ code: 'snapshot_unavailable' })]) } });
    await expect(stat(saved)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await rename(backup, saved); }
});

test('missing persisted validation is disclosed while saved source diff remains available', async () => {
  const saved = path.join(directory, 'project/.system/review/validation', `${validationId}.json`);
  const backup = path.join(directory, 'saved-validation.json');
  await rename(saved, backup);
  try {
    const result = await client.execute('design_get_comment_evidence', { workingCopyId, threadId });
    expect(result).toMatchObject({ ok: true, data: { diffStatus: 'available', total: 6, warnings: expect.arrayContaining([expect.objectContaining({ code: 'missing_reference' })]) } });
    if (result.ok) expect(result.data.validation).toBeUndefined();
  } finally { await rename(backup, saved); }
});

test('new discussion version invalidates evidence pagination and removes current addressed claims', async () => {
  const reply = await service.operations.execute('design_reply_comment', { workingCopyId, threadId, expectedThreadVersion: evidence.threadVersion, body: 'Please review another detail.' }, { kind: 'human', trustedLocal: true });
  expect(reply.ok).toBe(true);
  const stale = await client.execute('design_get_comment_evidence', { workingCopyId, threadId, cursor: evidence.nextCursor });
  expect(stale).toMatchObject({ ok: false, error: { code: 'thread_conflict' } });
  const current = await client.execute('design_get_comment_evidence', { workingCopyId, threadId });
  expect(current).toMatchObject({ ok: true, data: { diffStatus: 'not-addressed', diff: [], total: 0 } });
  if (current.ok) expect(current.data.validation).toBeUndefined();
});
