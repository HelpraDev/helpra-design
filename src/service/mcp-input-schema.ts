import { isDeepStrictEqual } from 'node:util';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { OperationDescription } from '../contracts/operations.js';

const objectBranches = z.array(z.object({
 type: z.literal('object'),
 properties: z.record(z.string(), z.record(z.string(), z.unknown())),
 required: z.array(z.string()).optional(),
})).nonempty();

export function mcpInputSchema(input: OperationDescription['inputSchema']): Tool['inputSchema'] {
 const schema = { ...input, type: 'object' as const };
 if (input.properties !== undefined) return schema;

 const branches = objectBranches.safeParse(input.oneOf ?? input.anyOf);
 if (!branches.success) return schema;
 const [first, ...rest] = branches.data;
 const fields = new Map<string, [Record<string, unknown>, ...Record<string, unknown>[]]>();
 for (const branch of branches.data) {
  for (const [name, property] of Object.entries(branch.properties)) {
   const alternatives = fields.get(name);
   if (!alternatives) fields.set(name, [property]);
   else if (!alternatives.some(existing => isDeepStrictEqual(existing, property))) alternatives.push(property);
  }
 }

 // Clients can discover every field at the root; the original branches still enforce valid combinations.
 const properties = Object.fromEntries(Array.from(fields, ([name, alternatives]) =>
  [name, alternatives.length === 1 ? alternatives[0] : { anyOf: alternatives }]));
 const required = first?.required?.filter(name => rest.every(branch => branch.required?.includes(name)));
 return { ...schema, properties, ...(required?.length ? { required } : {}) };
}
