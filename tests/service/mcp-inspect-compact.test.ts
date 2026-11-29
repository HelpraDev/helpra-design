import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { historyPrefix } from '../../src/project/revisions.js';
import type { DomNode } from '../../src/contracts/render.js';
import * as snapshots from '../../src/system/snapshot.js';
import { ergonomicsFixture } from './mcp-ergonomics.fixture.js';
import { render as renderRecord } from '../review/fixture.js';
import { compactInspection, INSPECTION_OBSERVATION_CHANGED_MESSAGE } from '../../src/service/inspect-page.js';
import type { InspectionResult } from '../../src/contracts/operations.js';
import { hashBytes } from '../../src/project/paths.js';
import { externalResult } from '../../src/service/remote-results.js';

const node = (id: string, nodeId: string, text: string, ownText: string, parentId?: string): DomNode => ({ id, nodeId, text, ownText, ownTextTruncated: false, ...(parentId ? { parentId } : {}), tag: 'button', rect: { x: 0, y: 0, width: 80, height: 30 }, tokens: [], mapping: 'unknown' });
const resultSchema = z.object({ ok: z.literal(true), data: z.object({
 mappingStatus: z.string(), componentMapping: z.string(), nodeId: z.string().optional(), confirmedAncestorNodeId: z.string().optional(), component: z.unknown().nullable(), source: z.unknown().nullable(),
 componentRef: z.object({ id: z.string() }).optional(), dom: z.object({ nodes: z.array(z.object({ id: z.string(), text: z.string(), nodeId: z.string().optional() })) }),
 projection: z.object({ totalNodes: z.number(), returnedNodes: z.number(), totalUsages: z.number(), ownText: z.string() }), nextCursor: z.string().optional(),
}) });
describe('compact selected inspection with one verified static snapshot/index', () => {
 let f: Awaited<ReturnType<typeof ergonomicsFixture>>;
 beforeAll(async () => { f = await ergonomicsFixture(); });
 afterEach(() => vi.restoreAllMocks());
 afterAll(async () => f?.close());
 const args = () => ({ workingCopyId: f.project.workingCopyId, artboardId: 'artboard-landing-desktop', renderId: 'render-test' });
 function replay(nodes: DomNode[]) {
  const record = { ...renderRecord('render-test', f.project.contentRevision), workingCopyId: f.project.workingCopyId, projectId: f.project.projectId, artboardId: 'artboard-landing-desktop' };
  vi.spyOn(f.renderer, 'getRender').mockResolvedValue(record);
  vi.spyOn(f.renderer, 'inspectDom').mockResolvedValue({ renderId: record.renderId, contentRevision: record.contentRevision, nodes, warnings: [] });
 }
 test('inner node retains selection, confirmed ancestor provenance and own text; static audit/index run once', async () => {
  replay([node('parent', 'hero-primary', 'ParentChild', 'Parent'), node('middle', 'runtime-middle', 'MiddleChild', 'Middle', 'parent'), node('child', 'runtime-inner', 'ChildDescendant', 'Child', 'middle'), node('unrelated', 'elsewhere', 'Other', 'Other')]);
  const audit = vi.spyOn(f.workspace, 'getSnapshot'), snapshot = vi.spyOn(snapshots, 'readDesignSnapshot'), index = vi.spyOn(snapshots, 'indexSnapshot');
  const response = await f.call('design_inspect', { ...args(), nodeId: 'runtime-inner' });
  expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(12 * 1024);
  const result = resultSchema.parse(JSON.parse(response.content[0]?.text ?? '{}')).data;
  expect(result).toMatchObject({ nodeId: 'runtime-inner', mappingStatus: 'nearest-component', componentMapping: 'verified', confirmedAncestorNodeId: 'hero-primary', component: null, componentRef: { id: 'component-button' }, dom: { nodes: [{ id: 'child', text: 'Child' }] }, projection: { totalNodes: 1, ownText: 'observed' } });
  expect(audit).toHaveBeenCalledOnce(); expect(snapshot).toHaveBeenCalledOnce(); expect(index).toHaveBeenCalledOnce();
  expect(f.renderer.inspectDom).toHaveBeenCalledWith({ renderId: 'render-test' });
 });
 test('runtime labels alone remain unknown; legacy full mode preserves descendant text and all DOM rows', async () => {
  const unlabeled = { ...node('unknown', 'runtime-unknown', 'Descendant repeats', 'Own'), componentId: 'component-button' };
  replay([unlabeled, node('other', 'other', 'Other full', 'Other own')]);
  const response = await f.call('design_inspect', { ...args(), nodeId: 'runtime-unknown' });
  expect(resultSchema.parse(JSON.parse(response.content[0]?.text ?? '{}')).data).toMatchObject({ componentMapping: 'unknown', component: null, mappingStatus: 'missing', dom: { nodes: [{ text: 'Own' }] } });
  const legacy = await f.operations.execute('design_inspect', { ...args(), nodeId: 'runtime-unknown' }, { kind: 'agent', trustedLocal: false });
  expect(legacy).toMatchObject({ ok: true, data: { dom: { nodes: [{ text: 'Descendant repeats' }, { text: 'Other full' }] } } });
  const full = await f.call('design_inspect', { ...args(), nodeId: 'runtime-unknown', view: 'full' });
  expect(JSON.parse(full.content[0]?.text ?? '{}')).toEqual(legacy);
 });
 test('large DOM pages are bounded and cursors reject changed selectors/revision/render', async () => {
  replay(Array.from({ length: 150 }, (_, i) => node(`id-${i}`, `node-${i}`, 'Repeated '.repeat(50), 'Escaped \\"\n😀'.repeat(30))));
  const ids: string[] = []; let cursor: string | undefined, first: string | undefined;
  do {
   const response = await f.call('design_inspect', { ...args(), limit: 200, ...(cursor ? { cursor } : {}) });
   expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(12 * 1024);
   const result = resultSchema.parse(JSON.parse(response.content[0]?.text ?? '{}')).data;
   ids.push(...result.dom.nodes.map(node => node.id)); cursor = result.nextCursor; first ??= cursor;
  } while (cursor);
  expect(ids).toHaveLength(150); expect(new Set(ids).size).toBe(150);
  for (const change of [{ nodeId: 'different' }, { instanceId: 'different' }, { renderId: 'different' }, { contentRevision: `sha256:${'f'.repeat(64)}` }, { view: 'full' }]) {
   expect((await f.call('design_inspect', { ...args(), cursor: first, ...change })).isError).toBe(true);
  }
 });
 test.each(['order', 'text', 'ownText', 'rect', 'parent'])('rejects a fresh same-size DOM observation with changed %s before applying its offset', async change => {
  const initial = [node('a', 'node-a', 'A with descendants', 'A'), node('b', 'node-b', 'B', 'B'), node('c', 'node-c', 'C', 'C')];
  replay(initial);
  const first = resultSchema.parse(JSON.parse((await f.call('design_inspect', { ...args(), limit: 1 })).content[0]?.text ?? '{}')).data;
  expect(first.dom.nodes.map(node => node.id)).toEqual(['a']); if (!first.nextCursor) throw new Error('Missing cursor');
  const changed = structuredClone(initial);
  if (change === 'order') [changed[0], changed[1]] = [changed[1]!, changed[0]!];
  else if (change === 'text') changed[0]!.text = 'Different descendant text, same own text';
  else if (change === 'ownText') changed[0]!.ownText = 'Different own text';
  else if (change === 'rect') changed[0]!.rect.x = 99;
  else changed[0]!.parentId = 'c';
  expect(changed).toHaveLength(initial.length); expect(new Set(changed.map(node => node.id))).toEqual(new Set(initial.map(node => node.id)));
  vi.mocked(f.renderer.inspectDom).mockResolvedValueOnce({ renderId: 'render-test', contentRevision: f.project.contentRevision, nodes: changed, warnings: [] });
  const response = await f.call('design_inspect', { ...args(), limit: 1, cursor: first.nextCursor });
  expect(response.isError).toBe(true);
  expect(JSON.parse(response.content[0]?.text ?? '{}')).toMatchObject({ ok: false, error: { code: 'invalid_input', message: INSPECTION_OBSERVATION_CHANGED_MESSAGE } });
 });
 test('unchanged complete observations continue without duplicates; restart and full modes need no previous observation', async () => {
  const initial = [node('a', 'node-a', 'A', 'A'), node('b', 'node-b', 'B', 'B'), node('c', 'node-c', 'C', 'C')];
  replay(initial);
  const ids: string[] = []; let cursor: string | undefined;
  do {
   const response = await f.call('design_inspect', { ...args(), limit: 1, ...(cursor ? { cursor } : {}) });
   expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(12 * 1024);
   const page = resultSchema.parse(JSON.parse(response.content[0]?.text ?? '{}')).data;
   ids.push(...page.dom.nodes.map(node => node.id)); cursor = page.nextCursor;
   if (cursor) expect(z.object({ observedListHash: z.string() }).parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8').slice('inspection:1:'.length))).observedListHash).toBe(hashBytes(JSON.stringify(initial)));
  } while (cursor);
  expect(ids).toEqual(['a', 'b', 'c']); expect(f.renderer.inspectDom).toHaveBeenCalledTimes(3);
  const changed = [initial[1]!, initial[0]!, initial[2]!];
  vi.mocked(f.renderer.inspectDom).mockResolvedValue({ renderId: 'render-test', contentRevision: f.project.contentRevision, nodes: changed, warnings: [] });
  const restarted = resultSchema.parse(JSON.parse((await f.call('design_inspect', { ...args(), limit: 1 })).content[0]?.text ?? '{}')).data;
  expect(restarted.dom.nodes.map(node => node.id)).toEqual(['b']);
  const full = await f.call('design_inspect', { ...args(), view: 'full' });
  expect(JSON.parse(full.content[0]?.text ?? '{}')).toMatchObject({ ok: true, data: { dom: { nodes: changed } } });
 });
 test('the observation hash includes ancestor context outside the selected instance rows', async () => {
  const initial = [node('ancestor', 'ancestor', 'Ancestor', 'Ancestor'), { ...node('a', 'node-a', 'A', 'A', 'ancestor'), instanceId: 'instance-selected' }, { ...node('b', 'node-b', 'B', 'B', 'ancestor'), instanceId: 'instance-selected' }];
  replay(initial);
  const input = { ...args(), instanceId: 'instance-selected', limit: 1 };
  const first = resultSchema.parse(JSON.parse((await f.call('design_inspect', input)).content[0]?.text ?? '{}')).data;
  expect(first.projection.totalNodes).toBe(2); if (!first.nextCursor) throw new Error('Missing cursor');
  const changed = structuredClone(initial); changed[0]!.rect.y = 123;
  vi.mocked(f.renderer.inspectDom).mockResolvedValueOnce({ renderId: 'render-test', contentRevision: f.project.contentRevision, nodes: changed, warnings: [] });
  const response = await f.call('design_inspect', { ...input, cursor: first.nextCursor });
  expect(JSON.parse(response.content[0]?.text ?? '{}')).toMatchObject({ ok: false, error: { code: 'invalid_input', message: INSPECTION_OBSERVATION_CHANGED_MESSAGE } });
 });
 test('remote validation guidance omits arbitrary details and messages', () => {
  expect(externalResult({ ok: false, error: { code: 'invalid_input', message: INSPECTION_OBSERVATION_CHANGED_MESSAGE, details: { secret: '/host/private' } } })).toMatchObject({ ok: false, error: { code: 'invalid_input', message: INSPECTION_OBSERVATION_CHANGED_MESSAGE } });
  for (const error of [{ code: 'invalid_input', message: '/host/private ' + INSPECTION_OBSERVATION_CHANGED_MESSAGE }, { code: 'forbidden', message: INSPECTION_OBSERVATION_CHANGED_MESSAGE }]) {
   const result = externalResult({ ok: false, error: { ...error, details: { secret: '/host/private' } } });
   expect(JSON.stringify(result)).not.toContain('/host/private'); expect(JSON.stringify(result)).not.toContain('Restart without cursor');
  }
 });
 test('foreign render identity and invalid requested revision fail before inspection', async () => {
  replay([]);
  for (const change of [{ workingCopyId: 'wc-foreign' }, { artboardId: 'artboard-app-desktop' }, { contentRevision: `sha256:${'f'.repeat(64)}` }]) expect((await f.call('design_inspect', { ...args(), ...change })).isError).toBe(true);
  expect(f.renderer.inspectDom).not.toHaveBeenCalled();
 });
 test('an old DOM port without ownText stays explicitly unavailable without copying descendant text', () => {
  const legacyNode = node('old', 'old', 'Repeating descendant', ''); delete legacyNode.ownText; delete legacyNode.ownTextTruncated;
  const result: InspectionResult = { projectId: 'project', workingCopyId: 'wc', artboardId: 'board', contentRevision: f.project.contentRevision, mappingStatus: 'missing', component: null, source: null, usages: [], coverage: { complete: false, known: 0, unknown: 1, warnings: [] }, warnings: [], dom: { renderId: 'render-old', contentRevision: f.project.contentRevision, nodes: [legacyNode], warnings: [] } };
  expect(compactInspection(result, { workingCopyId: 'wc', artboardId: 'board', view: 'compact' })).toMatchObject({ projection: { ownText: 'unavailable' }, dom: { nodes: [{ text: '' }] } });
 });
 test('pinned inspection preserves full saved-history audit and cannot reconstruct a missing current snapshot', async () => {
  replay([]);
  const saved = path.join(f.root, historyPrefix(f.project.contentRevision)), member = path.join(saved, 'files/src/unrelated-large.html'), original = await readFile(member);
  await writeFile(member, 'corrupt unrelated source');
  try { expect(JSON.parse((await f.call('design_inspect', args())).content[0]?.text ?? '{}')).toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } }); }
  finally { await writeFile(member, original); }
  await rename(path.join(saved, 'manifest.json'), path.join(saved, 'manifest.preserved'));
  const ensure = vi.spyOn(f.workspace, 'ensureSnapshot');
  try {
   const response = await f.call('design_inspect', { workingCopyId: f.project.workingCopyId, artboardId: 'artboard-landing-desktop', contentRevision: f.project.contentRevision });
   expect(JSON.parse(response.content[0]?.text ?? '{}')).toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } }); expect(ensure).not.toHaveBeenCalled();
  } finally { await rename(path.join(saved, 'manifest.preserved'), path.join(saved, 'manifest.json')); }
  expect(f.renderer.inspectDom).not.toHaveBeenCalled();
 });
});
