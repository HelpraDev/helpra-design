import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { diagnosticSchema, type Diagnostic } from '../contracts/common.js';
import type { OperationActor, OperationName } from '../contracts/operations.js';
import type { ProjectTopology } from '../contracts/project.js';
import type { ProjectWorkspace } from '../project/index.js';
import { hashBytes } from '../project/paths.js';
import { screenRecipePath } from '../project/screen-definitions.js';
import { assertApprovalStorageWritable } from '../project/approval-state.js';
import { observeSourceReplay } from '../project/transactions.js';

const scopedFiles = new Set<OperationName>(['design_apply_changes', 'design_patch_files']);
const topologyEdits = new Set<OperationName>(['design_mutate_topology', 'design_batch_topology']);
const namedArtboards = new Set<OperationName>(['design_create_artboard', 'design_duplicate_artboard']);
const descriptorEdits = new Set<OperationName>(['design_set_artboard_appearance', 'design_set_artboard_reference', 'design_set_screen_transitions']);

export function tracksArtboardReview(name: OperationName): boolean {
  return scopedFiles.has(name) || topologyEdits.has(name) || namedArtboards.has(name) || descriptorEdits.has(name);
}

const requestSchema = z.object({
  workingCopyId: z.string(),
  operationId: z.string().optional(),
  changeScope: z.object({ kind: z.string(), artboardId: z.string().optional() }).optional(),
});
const receiptSchema = z.object({
  previousRevision: z.string(),
  contentRevision: z.string(),
  changedPaths: z.array(z.string()),
  impact: z.object({ artboardIds: z.array(z.string()) }),
  diagnostics: z.array(diagnosticSchema),
  artboardId: z.string().optional(),
  steps: z.array(z.array(z.object({ id: z.string(), entity: z.string() }))).optional(),
});

export function reviewTargets(name: OperationName, request: z.infer<typeof requestSchema>, receipt: z.infer<typeof receiptSchema>, topology: ProjectTopology): Set<string> {
  const touched = new Set(receipt.changedPaths);
  const impacted = new Set(receipt.impact.artboardIds);
  if (namedArtboards.has(name) && receipt.artboardId) return new Set([receipt.artboardId]);
  if (topologyEdits.has(name) && receipt.steps) return new Set(receipt.steps.flatMap(step => step.filter(item => item.entity === 'artboard' && impacted.has(item.id)).map(item => item.id)));
  if (topologyEdits.has(name) || namedArtboards.has(name)) {
    return new Set(topology.artboards.filter(board => touched.has(board.path) && impacted.has(board.value.id)).map(board => board.value.id));
  }
  if (descriptorEdits.has(name)) return new Set(topology.artboards.filter(board => touched.has(board.path)).map(board => board.value.id));
  const target = topology.artboards.find(board => board.value.id === request.changeScope?.artboardId && impacted.has(board.value.id));
  if (!target) return new Set();
  const { entrypoint, scenario } = target.value;
  const directPaths = [target.path, entrypoint.path, screenRecipePath(entrypoint.path), scenario.fixturePath];
  const direct = directPaths.some(path => path !== undefined && touched.has(path));
  // The source scope guard has already rejected stylesheets shared with another artboard.
  const ownStylesheet = impacted.size === 1 && receipt.changedPaths.some(path => /\.css$/i.test(path));
  return new Set(direct || ownStylesheet ? [target.value.id] : []);
}

/** Finish an MCP edit and its review update before applying another explicit approval. */
export function createMcpArtboardReview(workspace: ProjectWorkspace) {
  const pending = new Map<string, Promise<unknown>>();
  return async function execute<T>(name: OperationName, input: unknown, actor: OperationActor, run: () => Promise<T>): Promise<T> {
    const auto = actor.kind === 'agent' && actor.channel === 'mcp' && tracksArtboardReview(name);
    if (!auto && name !== 'design_set_artboard_approval') return run();
    const request = requestSchema.safeParse(input);
    if (!request.success || (auto && scopedFiles.has(name) && request.data.changeScope?.kind !== 'artboard')) return run();
    const key = request.data.workingCopyId;
    const next = (pending.get(key) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      if (!auto) return run();
      const { result, replayed } = await observeSourceReplay(request.data.operationId, run);
      const receipt = receiptSchema.safeParse(result);
      if (receipt.success && receipt.data.previousRevision !== receipt.data.contentRevision) {
        try {
          if (replayed) {
            // Inspect review storage without changing approvals on source replays.
            const copy = (await workspace.listWorkingCopies()).find(copy => copy.workingCopyId === key);
            if (copy) await assertApprovalStorageWritable(copy.rootPath);
          } else {
            const operation = request.data.operationId ?? randomUUID();
            const id = 'mcp-' + hashBytes(JSON.stringify([name, operation, receipt.data.contentRevision])).slice(7);
            await workspace.markMcpArtboardsInProgress(key, id, topology => reviewTargets(name, request.data, receipt.data, topology));
          }
        } catch {
          // Source is already committed. Preserve its receipt so the caller can continue from the saved revision.
          const warning: Diagnostic = {
            code: 'review_unavailable', severity: 'warning',
            message: 'Source changes were saved. The automatic artboard approval update could not be completed.',
          };
          return { ...result, diagnostics: [...receipt.data.diagnostics, warning] };
        }
      }
      return result;
    });
    pending.set(key, next);
    try { return await next; }
    finally { if (pending.get(key) === next) pending.delete(key); }
  };
}
