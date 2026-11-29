import { DesignError } from '../contracts/common.js';
import type { ProjectTopology } from '../contracts/project.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import { graphCoverage, graphNodes, readGraph } from './projection.js';
import { evidenceValidator } from './evidence.js';
import { verifyRelation } from './relations.js';

export async function validateGraph(reader: SnapshotReader, projectId: string, topology: ProjectTopology, complete = false) {
 const nodes = graphNodes(topology), graph = await readGraph(reader, projectId, nodes);
 const coverage = graphCoverage(nodes, graph);
 if (complete && coverage.metadata !== 'complete') throw new DesignError('graph_invalid', 'Published graph needs every native entity description');
 if (graph) {
  const validator = evidenceValidator(reader);
  for (const node of Object.values(graph.nodes)) for (const evidence of node.evidence) await validator.locate(evidence);
  for (const reference of graph.references) for (const evidence of reference.evidence) await validator.locate(evidence);
  for (const relation of graph.relations) await verifyRelation(relation, topology, validator);
 }
 const { missingDescriptionIds, runtimeVerified, ...receipt } = coverage;
 return receipt;
}
