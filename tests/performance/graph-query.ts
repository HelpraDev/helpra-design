/** Method-only profile of an already saved, isolated native fixture. No HTTP or production calls. */
import { deepStrictEqual } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { idSchema, revisionSchema } from '../../src/contracts/common.js';
import { createWorkspaceService } from '../../src/project/index.js';
import { readSnapshotTopology } from '../../src/project/snapshot-topology.js';
import { graphNodes } from '../../src/graph/projection.js';
import { queryGraph } from '../../src/graph/query.js';

const filename = process.env.PERF_NATIVE_FIXTURE;
if (!filename) throw new Error('PERF_NATIVE_FIXTURE must identify the owned native fixture JSON');
const fixture = z.object({ stateDir: z.string(), business: z.object({ projectId: idSchema, contentRevision: revisionSchema }) }).parse(JSON.parse(await readFile(filename, 'utf8')));
const workspace = await createWorkspaceService({ stateDir: fixture.stateDir, watch: false });
try {
 const copy = (await workspace.listWorkingCopies()).find(entry => entry.projectId === fixture.business.projectId);
 if (!copy) throw new Error('Native Business snapshot must already be registered and saved');
 // PublicationStore builds this exact projection during its mandatory startup audit.
 // Fixture preparation is outside method timings; service wiring is covered by focused tests.
 const saved = await workspace.openSnapshot(copy.workingCopyId, fixture.business.contentRevision, { requireSaved: true });
 const nodes = graphNodes((await readSnapshotTopology(saved)).topology);
 console.log(JSON.stringify({ indexNodes: nodes.length, indexBytes: Buffer.byteLength(JSON.stringify(nodes)) }));
 let scans = 0, reads = new Map<string, number>();
 const originalRevision = workspace.revision.bind(workspace), originalOpen = workspace.openSnapshot.bind(workspace);
 workspace.revision = async (...args) => { scans++; return originalRevision(...args); };
 workspace.openSnapshot = async (...args) => {
  const reader = await originalOpen(...args), mark = (file: string) => reads.set(file, reader.members.get(file)?.size ?? 0);
  return { ...reader, async readFile(file) { mark(file); return reader.readFile(file); }, async readBytes(file) { mark(file); return reader.readBytes(file); } };
 };
 for (const query of ['Тариф', 'Тариф и оплата · Тариф']) {
  const input = { workingCopyId: copy.workingCopyId, kind: 'artboard' as const, query, limit: 3 };
  const run = async (indexed: boolean) => {
   reads = new Map(); const before = scans, cpu = process.cpuUsage(), start = performance.now();
   const output = await queryGraph(workspace, input, fixture.business.contentRevision, indexed ? async (id, revision) => id === copy.workingCopyId && revision === fixture.business.contentRevision ? structuredClone(nodes) : undefined : undefined);
   const ms = performance.now() - start, used = process.cpuUsage(cpu);
   const metrics = { ms, cpuMs: (used.user + used.system) / 1000, liveRevisionCalls: scans - before, members: reads.size, memberBytes: [...reads.values()].reduce((a, b) => a + b, 0), artboardDescriptors: [...reads.keys()].filter(file => file.endsWith('/artboard.json')).length, htmlCssMembers: [...reads.keys()].filter(file => /\.(html?|css)$/.test(file)).length };
   return { output, metrics };
  };
  const exhaustive = await run(false), indexed = await run(true);
  deepStrictEqual(indexed.output, exhaustive.output);
  console.log(JSON.stringify({ query, outputEqual: true, total: indexed.output.total, items: indexed.output.items.length, continuation: Boolean(indexed.output.nextCursor), exhaustive: exhaustive.metrics, indexed: indexed.metrics }));
 }
} finally { await workspace.close(); }
