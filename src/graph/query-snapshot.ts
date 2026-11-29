import type { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import { designLockSchema, manifestSchema } from '../contracts/project.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import type { GraphNode, GraphRow } from '../contracts/graph.types.js';
import { parseDescriptor } from '../project/format.js';
import { readSnapshotTopology } from '../project/snapshot-topology.js';
import { graphNodes } from './projection.js';

async function descriptor<T>(reader: SnapshotReader, file: string, schema: z.ZodType<T>): Promise<T> {
 const { content } = await reader.readFile(file);
 let value: unknown;
 try { value = JSON.parse(content); } catch { throw new DesignError('invalid_input', 'Saved descriptor is invalid JSON', { path: file }); }
 return parseDescriptor(value, file, schema);
}

/** Only a current startup-verified publication may supply this compact projection. */
export async function readQueryNodes(reader: SnapshotReader, indexed?: GraphNode[]) {
 if (!indexed) {
  const { manifest, topology } = await readSnapshotTopology(reader);
  return { manifest, nodes: graphNodes(topology) };
 }
 const manifest = await descriptor(reader, 'design.manifest.json', manifestSchema);
 await descriptor(reader, 'design.lock.json', designLockSchema);
 return { manifest, nodes: indexed };
}

/** Every matching node, including later pages, and its parents retain saved-member integrity checks. */
export async function verifyQueryMembers(reader: SnapshotReader, rows: GraphRow[], nodes: GraphNode[]): Promise<void> {
 const byId = new Map(nodes.map(node => [node.id, node])), seen = new Set<string>(), paths = new Set<string>();
 for (const row of rows) {
  if (row.type !== 'node') continue;
  let node: GraphNode | undefined = row.node;
  while (node && !seen.has(node.id)) {
   seen.add(node.id); paths.add(node.descriptorPath);
   if (node.parentId && !byId.has(node.parentId)) throw new DesignError('graph_invalid', 'Published graph parent is missing');
   node = node.parentId ? byId.get(node.parentId) : undefined;
  }
 }
 const files = [...paths];
 for (let start = 0; start < files.length; start += 8) await Promise.all(files.slice(start, start + 8).map(file => reader.readBytes(file)));
}
