import { z } from 'zod';
import { hashSchema, idSchema, rectSchema, relativePathSchema } from './common.js';
import { treeGenerationSchema } from './render-inspection.schemas.js';

export const sourceLocationSchema = z.strictObject({
  path: z.string(), exportName: z.string().optional(), hash: hashSchema, line: z.number().int().positive().optional(),
});
export type SourceLocation = z.infer<typeof sourceLocationSchema>;

// Existing push, selection and replay messages share this legacy row shape.
export const domNodeSchema = z.strictObject({
  id: z.string(), nodeId: z.string().optional(), instanceId: z.string().optional(),
  componentId: z.string().optional(), variant: z.string().optional(), tag: z.string(),
  text: z.string().max(500), ownText: z.string().max(500).optional(), ownTextTruncated: z.boolean().optional(),
  parentId: z.string().optional(), rect: rectSchema, source: sourceLocationSchema.optional(),
  tokens: z.array(z.string()), mapping: z.enum(['explicit', 'unknown']),
});

export const QUERY_TREE_MAX_BYTES = 1024 * 1024;
const rowLimit = 10_000;
const authoredName = z.string().max(200);
export const queryTreeNodeSchema = domNodeSchema.extend({
  id: idSchema, parentId: idSchema.optional(), tag: z.string().min(1).max(128),
  nodeId: authoredName.optional(), instanceId: authoredName.optional(),
  componentId: authoredName.optional(), variant: authoredName.optional(),
  source: sourceLocationSchema.extend({ path: relativePathSchema, exportName: authoredName.optional() }).optional(),
  tokens: z.array(z.string().min(1).max(256)).max(32),
});

export const queryTreeRequestSchema = z.strictObject({ requestId: idSchema.optional() });
const replySchema = z.strictObject({ requestId: idSchema, generation: treeGenerationSchema, truncated: z.boolean() });
const correlatedTree = z.strictObject({ nodes: z.array(queryTreeNodeSchema).max(rowLimit), reply: replySchema });
const encoder = new TextEncoder();

// Count compact UTF-8 JSON, including array separators and reply metadata.
// Stop at the first row over budget without allocating a second copy of the tree.
function fitsTreeBudget({ nodes, reply }: z.infer<typeof correlatedTree>): boolean {
  let bytes = encoder.encode(JSON.stringify({ nodes: [], reply })).byteLength;
  for (const [index, node] of nodes.entries()) {
    bytes += encoder.encode(JSON.stringify(node)).byteLength + (index === 0 ? 0 : 1);
    if (bytes > QUERY_TREE_MAX_BYTES) return false;
  }
  return true;
}

// Check the discriminator before walking any rows on the legacy path.
const legacyTree = z.looseObject({ reply: z.undefined().optional() }).pipe(
  z.strictObject({ nodes: z.array(domNodeSchema).max(rowLimit), reply: z.undefined().optional() }),
);
export const queryTreeResponseSchema = z.union([
  legacyTree,
  correlatedTree.refine(fitsTreeBudget, {
    message: 'Correlated tree exceeds its serialized byte budget',
    when: (payload) => payload.issues.length === 0,
  }),
]);
export type QueryTreeRequest = z.infer<typeof queryTreeRequestSchema>;
export type QueryTreeResponse = z.infer<typeof queryTreeResponseSchema>;
