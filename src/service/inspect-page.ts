import { z } from 'zod';
import { DesignError, hashSchema } from '../contracts/common.js';
import type { InspectionResult, OperationInput } from '../contracts/operations.js';
import { mcpTextBytes } from './mcp-content.js';
import { hashBytes } from '../project/paths.js';

export const INSPECTION_OBSERVATION_CHANGED_MESSAGE = 'Inspection observation changed. Restart without cursor or request view:"full" for one observation.';

const cursorSchema = z.strictObject({
 workingCopyId: z.string(), artboardId: z.string(), contentRevision: z.string(), renderId: z.string().nullable(),
 nodeId: z.string().nullable(), instanceId: z.string().nullable(), observedListHash: hashSchema, offset: z.number().int().nonnegative(),
});
const prefix = 'inspection:1:';
function scope(input: OperationInput<'design_inspect'>, revision: string) {
 return { workingCopyId: input.workingCopyId, artboardId: input.artboardId, contentRevision: revision, renderId: input.renderId ?? null, nodeId: input.nodeId ?? null, instanceId: input.instanceId ?? null };
}
function cursor(input: OperationInput<'design_inspect'>, revision: string, offset: number, observedListHash: string): string {
 return Buffer.from(prefix + JSON.stringify({ ...scope(input, revision), observedListHash, offset })).toString('base64url');
}
export function inspectionContinuation(input: OperationInput<'design_inspect'>): { revision: string; offset: number; observedListHash: string } | undefined {
 if (!input.cursor) return undefined;
 try {
  if (input.view !== 'compact') throw new Error('Full reads have no cursor');
  const decoded = Buffer.from(input.cursor, 'base64url').toString('utf8');
  if (!decoded.startsWith(prefix)) throw new Error('Wrong cursor');
  const parsed = cursorSchema.parse(JSON.parse(decoded.slice(prefix.length)));
  if (input.contentRevision && input.contentRevision !== parsed.contentRevision || cursor(input, parsed.contentRevision, parsed.offset, parsed.observedListHash) !== input.cursor) throw new Error('Selectors differ');
  return { revision: parsed.contentRevision, offset: parsed.offset, observedListHash: parsed.observedListHash };
 } catch { throw new DesignError('invalid_input', 'Inspection cursor differs from the revision or selectors', { field: 'cursor', expected: 'cursor from the same inspection' }); }
}

export function compactInspection(result: InspectionResult, input: OperationInput<'design_inspect'>, start = 0, expectedListHash?: string): InspectionResult {
 const observedListHash = hashBytes(JSON.stringify(result.dom?.nodes ?? []));
 if (input.cursor && expectedListHash !== observedListHash) throw new DesignError('invalid_input', INSPECTION_OBSERVATION_CHANGED_MESSAGE, { field: 'cursor', expected: 'omit cursor or choose view:full' });
 const nodes = (result.dom?.nodes ?? []).filter(node => (!input.nodeId || node.nodeId === input.nodeId) && (!input.instanceId || node.instanceId === input.instanceId));
 if (input.cursor && start >= nodes.length) throw new DesignError('invalid_input', 'Inspection cursor is outside the selected nodes');
 const allWarnings = [...result.warnings, ...result.coverage.warnings, ...(result.dom?.warnings ?? [])];
 const selected = nodes.slice(start, start + (input.limit ?? 20)).map(node => ({ ...node, text: node.ownText ?? '', ownText: undefined, ownTextTruncated: node.ownText === undefined ? undefined : node.ownTextTruncated ?? false }));
 const make = (): InspectionResult => ({
  ...result, ...(!input.nodeId && !input.instanceId ? { mappingStatus: 'not-selected', source: null } : {}), component: null, ...(result.component ? { componentRef: { id: result.component.id, name: result.component.name } } : {}), usages: [],
  coverage: { ...result.coverage, warnings: [] }, warnings: allWarnings.slice(0, 3),
  ...(result.dom ? { dom: { ...result.dom, nodes: selected, warnings: [] } } : {}),
  projection: { view: 'compact', totalNodes: nodes.length, returnedNodes: selected.length, totalUsages: result.usages.length, componentBody: 'omitted', ownText: result.dom && selected.every(node => node.ownTextTruncated !== undefined) ? 'observed' : 'unavailable', totalWarnings: allWarnings.length, returnedWarnings: Math.min(3, allWarnings.length) },
  ...(start + selected.length < nodes.length ? { nextCursor: cursor(input, result.contentRevision, start + selected.length, observedListHash) } : {}),
 });
 while (selected.length && mcpTextBytes(make()) > 12 * 1024) selected.pop();
 if ((!selected.length && nodes.length) || mcpTextBytes(make()) > 12 * 1024) throw new DesignError('resource_limit', 'Inspection metadata exceeds the compact budget; request view:full explicitly');
 return make();
}
