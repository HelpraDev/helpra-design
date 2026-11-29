import { expect, test } from 'vitest';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { jsonPointer } from '../../src/graph/evidence.js';
import { serverFixture } from './server-harness.js';
import { loadProject } from '../../src/project/format.js';
import { graphSidecarSchema } from '../../src/contracts/graph.schemas.js';
import { validatePublication } from '../../src/publication/validate.js';
import { hashBytes } from '../../src/project/paths.js';

test('verified navigation needs exact enabled href plus unique proven same-canvas target', async () => {
 const f = await serverFixture(), root = f.roots.business;
 try {
  const loaded = await loadProject(root), source = loaded.topology.artboards[0], target = loaded.topology.artboards[1], canvas = loaded.topology.canvases[0];
  if (!source || !target || !canvas || source.value.pageId !== target.value.pageId) throw new Error('Fixture needs sibling artboards');
  source.value.extensions = { sourceArchive: 'Fixture/Source.zip', originalEntrypoint: 'Source.html' };
  target.value.extensions = { sourceArchive: 'Fixture/Target.zip', originalEntrypoint: 'Target.html' };
  canvas.value.extensions = { originalCanvas: 'Fixture' };
  for (const entry of [source, target, canvas]) await writeFile(path.join(root, entry.path), JSON.stringify(entry.value));
  const sourceHtml = path.join(root, source.value.entrypoint.path); await writeFile(sourceHtml, '<!doctype html><a href="Target.html">Target</a>');
  const graph = graphSidecarSchema.parse(JSON.parse(await readFile(path.join(root, 'design.graph.json'), 'utf8')) as unknown);
  graph.relations = [{ id: 'relation-navigation', sourceId: source.value.id, targetId: target.value.id, kind: 'navigation', label: 'Target', verification: 'source', evidence: [{ path: source.value.entrypoint.path, hash: hashBytes(await readFile(sourceHtml)), line: 1 }, { path: source.path, hash: '', jsonPointer: '/extensions/sourceArchive' }, { path: target.path, hash: '', jsonPointer: '/extensions/sourceArchive' }, { path: target.path, hash: '', jsonPointer: '/extensions/originalEntrypoint' }] }];
  const save = async (): Promise<void> => {
   for (const entry of [...Object.values(graph.nodes), ...graph.relations, ...graph.references]) for (const evidence of entry.evidence) evidence.hash = hashBytes(await readFile(path.join(root, evidence.path)));
   await writeFile(path.join(root, 'design.graph.json'), JSON.stringify(graph));
  };
  await save(); expect((await validatePublication(root, f.business.projectId, undefined, true)).graph.verifiedRelations).toBe(1);
  for (const html of ['<!doctype html><a data-catalog-prevent-default href="Target.html">Target</a>', '<!doctype html><a data-chat-row href="Target.html">Target</a>', '<!doctype html><a href="Other.html">Target</a>', '<!doctype html><a href="Target.html?state=unknown">Target</a>']) {
   await writeFile(sourceHtml, html); await save(); await expect(validatePublication(root, f.business.projectId, undefined, true)).rejects.toMatchObject({ code: 'graph_invalid' });
  }
  await writeFile(sourceHtml, '<!doctype html><a href="Target.html">Target</a>'); await save();
  const relation = graph.relations[0]; if (!relation) throw new Error('Missing fixture relation');
  relation.evidence = relation.evidence.filter(evidence => evidence.jsonPointer !== '/extensions/originalEntrypoint'); await save();
  await expect(validatePublication(root, f.business.projectId, undefined, true)).rejects.toMatchObject({ code: 'graph_invalid' });
 } finally { await rm(f.directory, { recursive: true, force: true }); }
});

test('graph evidence rejects wrong hashes, missing pointers and unsupported selectors', async () => {
 const f = await serverFixture(), root = f.roots.business;
 try {
  const filename = path.join(root, 'design.graph.json'), original = await readFile(filename, 'utf8');
  for (const mode of ['hash', 'pointer', 'selector', 'line'] as const) {
   const graph = graphSidecarSchema.parse(JSON.parse(original) as unknown), node = Object.values(graph.nodes)[0]; if (!node) throw new Error('Missing fixture node');
   const evidence = node.evidence[0]; if (!evidence) throw new Error('Missing fixture evidence');
   if (mode === 'hash') evidence.hash = `sha256:${'0'.repeat(64)}`;
   if (mode === 'pointer') evidence.jsonPointer = '/missing';
   if (mode === 'selector') { delete evidence.jsonPointer; evidence.selector = 'main > a:nth-child(2)'; }
   if (mode === 'line') { delete evidence.jsonPointer; evidence.line = 1_000_000; }
   await writeFile(filename, JSON.stringify(graph));
   await expect(validatePublication(root, f.business.projectId, undefined, true)).rejects.toMatchObject({ code: 'graph_invalid' });
  }
 } finally { await rm(f.directory, { recursive: true, force: true }); }
});

test('JSON evidence pointers use JSON array members rather than JavaScript properties', () => {
 expect(jsonPointer({ variants: ['first', 'second'], 'a/b': { '~': true } }, '/variants/1')).toBe('second');
 expect(jsonPointer({ 'a/b': { '~': true } }, '/a~1b/~0')).toBe(true);
 for (const pointer of ['/variants/length', '/variants/01', '/variants/-', '/variants/-1', '/variants/2']) expect(() => jsonPointer({ variants: ['first', 'second'] }, pointer)).toThrow();
});
