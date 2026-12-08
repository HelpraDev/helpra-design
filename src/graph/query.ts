import { isEmptySketch } from '../project/artboard-source.js';
import { z } from 'zod';
import { DesignError, idSchema, revisionSchema } from '../contracts/common.js';
import type { WorkspaceService } from '../contracts/project.js';
import type { GraphNode, GraphQueryInput, GraphQueryResult, GraphRow, GraphSidecar } from '../contracts/graph.types.js';
import { graphQueryInputSchema } from '../contracts/graph.schemas.js';
import { readQueryNodes, verifyQueryMembers } from './query-snapshot.js';
import { graphCoverage, readGraph } from './projection.js';
import { SNAPSHOT_LEASE_MS } from '../project/snapshot-retention.js';
import { withSnapshotReadScope } from '../project/snapshot-read-scope.js';
import { tryAutomaticSnapshot } from '../project/snapshot-capacity.js';
import { boundedTopologyReader } from '../project/descriptor-read-budget.js';

const cursorSchema = z.strictObject({ operation: z.literal('design_query_graph'), workingCopyId: idSchema, contentRevision: revisionSchema,
 selector: z.string().max(2048), offset: z.number().int().positive(), visibilityVersion: z.number().int().positive().optional(),
 expiresAt: z.number().int().positive().optional() });
function fingerprint(input: GraphQueryInput): string { return JSON.stringify({ query: input.query ?? null, nodeId: input.nodeId ?? null, kind: input.kind ?? null, direction: input.direction ?? 'both' }); }
function encode(value: z.infer<typeof cursorSchema>): string { return Buffer.from(JSON.stringify(value)).toString('base64url'); }
function decode(input: GraphQueryInput): z.infer<typeof cursorSchema> | undefined {
 if (!input.cursor) return undefined;
 try {
  const value = cursorSchema.parse(JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')) as unknown);
  if (encode(value) !== input.cursor || value.workingCopyId !== input.workingCopyId || value.selector !== fingerprint(input) || input.contentRevision && input.contentRevision !== value.contentRevision) throw new Error('Cursor binding differs');
  return value;
 } catch { throw new DesignError('invalid_input', 'Graph cursor belongs to another selector, revision or working copy'); }
}
function rows(nodes: GraphNode[], graph: GraphSidecar | undefined, input: GraphQueryInput): GraphRow[] {
 const compact = nodes.map(node => ({ ...node, ...(graph?.nodes[node.id] ? { description: graph.nodes[node.id]?.description } : {}) }));
 const byId = new Map(compact.map(node => [node.id, node]));
 const sorted = (values: GraphNode[]): GraphNode[] => values.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
 if (!input.nodeId) return sorted(compact.filter(node => (!input.kind ? input.query ? true : node.kind === 'canvas' : node.kind === input.kind) && (!input.query || `${node.name}\n${node.description ?? ''}`.toLowerCase().includes(input.query)))).map(node => ({ type: 'node', node }));
 const selected = byId.get(input.nodeId);
 if (!selected || input.kind && selected.kind !== input.kind) throw new DesignError('missing_reference', 'Graph node does not match an existing native identity');
 const included = new Set<string>(), result: GraphRow[] = [];
 const add = (node?: GraphNode): void => { if (node && !included.has(node.id)) { included.add(node.id); result.push({ type: 'node', node }); } };
 add(selected);
 let parent = selected.parentId ? byId.get(selected.parentId) : undefined;
 while (parent) { add(parent); parent = parent.parentId ? byId.get(parent.parentId) : undefined; }
 sorted(compact.filter(node => node.parentId === selected.id)).forEach(add);
 const direction = input.direction ?? 'both';
 const relations = (graph?.relations ?? []).filter(relation => direction !== 'incoming' && relation.sourceId === selected.id || direction !== 'outgoing' && relation.targetId === selected.id).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
 for (const relation of relations) { add(byId.get(relation.sourceId)); add(byId.get(relation.targetId)); }
 for (const relation of relations) result.push({ type: 'relation', relation });
 if (direction !== 'incoming') for (const reference of (graph?.references ?? []).filter(reference => reference.sourceId === selected.id).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) result.push({ type: 'reference', reference });
 return result;
}
/** Remote current revision is supplied by validated publication; only saved metadata is read. */
export async function queryGraph(workspace: WorkspaceService, raw: GraphQueryInput, publishedRevision?: string, publishedNodes?: (workingCopyId: string, revision: string) => Promise<GraphNode[] | undefined>): Promise<GraphQueryResult> {
 return withSnapshotReadScope(() => scopedGraphQuery(workspace, raw, publishedRevision, publishedNodes));
}

async function scopedGraphQuery(workspace: WorkspaceService, raw: GraphQueryInput, publishedRevision?: string, publishedNodes?: (workingCopyId: string, revision: string) => Promise<GraphNode[] | undefined>): Promise<GraphQueryResult> {
 const input = graphQueryInputSchema.parse(raw), cursor = decode(input);
 if (cursor?.expiresAt && cursor.expiresAt <= Date.now()) throw new DesignError('snapshot_unavailable', 'Graph cursor expired');
 const revision = cursor?.contentRevision ?? input.contentRevision ?? publishedRevision ?? (await workspace.revision(input.workingCopyId)).contentRevision;
 const requireSaved = !!cursor || !!input.contentRevision || publishedRevision !== undefined;
 const reader = boundedTopologyReader(await workspace.openSnapshot(input.workingCopyId, revision, { requireSaved, readOnly: !requireSaved }));
 if (cursor && cursor.visibilityVersion !== reader.visibilityVersion) throw new DesignError('visibility_conflict', 'Project visibility changed. Start a new graph query.');
 const indexed = publishedRevision !== undefined && input.query ? await publishedNodes?.(input.workingCopyId, revision) : undefined;
 const { manifest, nodes } = await readQueryNodes(reader, indexed);
 const registered = (await workspace.listWorkingCopies()).find(entry => entry.workingCopyId === input.workingCopyId);
 if (!registered || registered.projectId !== manifest.projectId) throw new DesignError('source_conflict', 'Saved graph project differs from registered identity');
 const graph = await readGraph(reader, manifest.projectId, nodes), coverage = graphCoverage(nodes, graph);
 const all = rows(nodes, graph, input), offset = cursor?.offset ?? 0, limit = input.limit ?? 50;
 if (cursor && offset >= all.length) throw new DesignError('invalid_input', 'Graph cursor offset is outside its saved result');
 const items = all.slice(offset, offset + limit).map((row): GraphRow => {
  if (row.type !== 'node' || !row.node.artboard || !isEmptySketch(reader, row.node.artboard.entrypoint.path)) return row;
  return { ...row, node: { ...row.node, artboard: { ...row.node.artboard, isEmptySketch: true } } };
 });
 if (indexed) await verifyQueryMembers(reader, all, nodes);
 const warnings = coverage.metadata === 'complete' ? [] : [{ code: 'graph_metadata_missing', severity: 'warning' as const, message: 'Semantic descriptions are absent or incomplete in this immutable revision.' }];
 // Only a verified immutable snapshot can back a graph cursor.
 const saved = reader.record.available || !requireSaved && Boolean(await tryAutomaticSnapshot(workspace, input.workingCopyId, revision));
 const expiresAt = publishedRevision === undefined ? Date.now() + SNAPSHOT_LEASE_MS : undefined;
 let nextCursor: string | undefined;
 if (offset + limit < all.length) {
  if (!saved || expiresAt && workspace.leaseSnapshots && !await workspace.leaseSnapshots(input.workingCopyId, [revision], expiresAt)) {
   warnings.push({ code: 'checkpoint_unavailable', severity: 'warning', message: 'Could not protect the next graph page.' });
  } else {
   nextCursor = encode({ operation: 'design_query_graph', workingCopyId: input.workingCopyId, contentRevision: revision,
    selector: fingerprint(input), offset: offset + limit, visibilityVersion: reader.visibilityVersion, expiresAt });
  }
 }
 return { projectId: manifest.projectId, workingCopyId: input.workingCopyId, contentRevision: revision, items, total: all.length, coverage, warnings, ...(nextCursor ? { nextCursor } : {}) };
}
