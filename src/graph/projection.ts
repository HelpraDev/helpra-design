import { DesignError } from '../contracts/common.js';
import type { ProjectTopology } from '../contracts/project.js';
import type { ProjectReadBudget, SnapshotReader } from '../contracts/project-read.types.js';
import type { GraphCoverage, GraphNode, GraphSidecar } from '../contracts/graph.types.js';
import { graphSidecarSchema } from '../contracts/graph.schemas.js';
import { isForbiddenSourcePath } from '../project/paths.js';

export function graphNodes(topology: ProjectTopology): GraphNode[] {
 const nodes: GraphNode[] = [];
 const pages = new Map(topology.pages.map(page => [page.value.id, page.value]));
 for (const { path, value } of topology.canvases) nodes.push({ id: value.id, kind: 'canvas', name: value.name, descriptorPath: path });
 for (const { path, value } of topology.pages) nodes.push({ id: value.id, kind: 'page', name: value.name, parentId: value.canvasId, canvasId: value.canvasId, descriptorPath: path });
 for (const { path, value } of topology.artboards) {
  const page = pages.get(value.pageId);
  nodes.push({ id: value.id, kind: 'artboard', name: value.name, parentId: value.pageId, canvasId: page?.canvasId, pageId: value.pageId, descriptorPath: path, artboard: { entrypoint: value.entrypoint, theme: value.theme, viewport: value.viewport, scenario: value.scenario.id, ...(value.background ? { background: value.background } : {}) } });
 }
 return nodes;
}
export function graphCoverage(nodes: GraphNode[], graph?: GraphSidecar): GraphCoverage {
 const missing = nodes.filter(node => !graph?.nodes[node.id]);
 return { metadata: !graph ? 'missing' : missing.length ? 'partial' : 'complete', totalNodes: nodes.length, describedNodes: nodes.length - missing.length, missingDescriptionIds: missing.slice(0, 200).map(node => node.id), verifiedRelations: graph?.relations.length ?? 0, unresolvedReferences: graph?.references.filter(reference => reference.status === 'unresolved' || reference.status === 'ambiguous').length ?? 0, disabledReferences: graph?.references.filter(reference => reference.status === 'disabled').length ?? 0, unsupportedReferences: graph?.references.filter(reference => reference.status === 'unsupported').length ?? 0, runtimeVerified: false };
}
export async function readGraph(reader: SnapshotReader, projectId: string, nodes: GraphNode[], budget?: ProjectReadBudget): Promise<GraphSidecar | undefined> {
 const member = reader.members.get('design.graph.json');
 if (!member) return undefined;
 if (member.size > 8 * 1024 * 1024) throw new DesignError('graph_invalid', 'Graph sidecar exceeds 8 MiB');
 const { content } = await reader.readFile('design.graph.json');
 const validate = (raw: unknown) => graphSidecarSchema.safeParse(raw);
 let parsed: ReturnType<typeof validate>;
 try { parsed = budget ? budget.parseJson(content, validate) : validate(JSON.parse(content)); }
 catch (error) { if (error instanceof SyntaxError) throw new DesignError('graph_invalid', 'Graph sidecar JSON is invalid'); throw error; }
 if (!parsed.success) throw new DesignError('graph_invalid', 'Graph sidecar does not match its schema');
 const graph = parsed.data;
 if (graph.projectId !== projectId) throw new DesignError('graph_invalid', 'Graph project identity differs');
 const byId = new Map(nodes.map(node => [node.id, node]));
 const ids = new Set<string>();
 const evidence = [];
 for (const [id, value] of Object.entries(graph.nodes)) {
  if (byId.get(id)?.kind !== value.kind) throw new DesignError('graph_invalid', 'Graph node identity or kind differs');
  evidence.push(...value.evidence);
 }
 for (const entry of [...graph.relations, ...graph.references]) {
  if (ids.has(entry.id) || byId.get(entry.sourceId)?.kind !== 'artboard') throw new DesignError('graph_invalid', 'Duplicate relation ID or unknown source');
  ids.add(entry.id);
  if ('targetId' in entry && (entry.targetId === entry.sourceId || byId.get(entry.targetId)?.kind !== 'artboard')) throw new DesignError('graph_invalid', 'Unknown or identical relation endpoint');
  evidence.push(...entry.evidence);
 }
 for (const item of evidence) {
  if (isForbiddenSourcePath(item.path) || item.path === 'exports' || item.path.startsWith('exports/') || reader.members.get(item.path)?.hash !== item.hash) throw new DesignError('graph_invalid', 'Graph evidence is outside matching saved source members');
 }
 return graph;
}
