import { z } from 'zod';
import { DesignError, type OperationResult } from '../contracts/common.js';
import { operationSchemas, type OperationActor, type OperationDispatcher, type OperationInput, type OperationName, type OperationOutput } from '../contracts/operations.js';
import { inputFailure } from '../contracts/input-errors.js';
import { legacyExportIdSchema } from '../contracts/source-export.schemas.js';
import { createMcpArtboardReview } from './mcp-artboard-review.js';
import { operationAllowed } from './operation-policy.js';
import type { OperationHandlers, OperationServices } from './operations.js';
import { externalResult } from './remote-results.js';
import { failure, portable } from './results.js';
import { withForegroundReview } from '../shared/maintenance-budget.js';
import { SharedWork } from '../shared/shared-work.js';
import type { WorkBudget } from './work-budget.js';
import { withSnapshotReadScope } from '../project/snapshot-read-scope.js';

type ParsedInput<N extends OperationName> = z.output<(typeof operationSchemas)[N]>;
const reviewImageResults = new Set<OperationName>([
  'design_list_comments', 'design_get_comment_evidence', 'design_create_comment', 'design_reply_comment',
  'design_set_comment_status', 'design_mark_addressed', 'design_prepare_handoff',
  'design_list_artboard_approvals', 'design_set_artboard_approval', 'design_upload_review_attachment',
]);
const expensive = new Set<OperationName>(['design_validate', 'design_get_system_catalog', 'design_get_project_brief', 'design_find_elements', 'design_list_comments', 'design_prepare_handoff', 'design_render', 'design_inspect', 'design_screenshot_artboard', 'design_screenshot_region', 'design_screenshot_comment', 'design_export', 'design_list_assets']);

export function dispatchOperations({ workspace, mode = 'local', publication, publisher, reviewResourceLinks }: OperationServices,
  handlers: OperationHandlers, budget: WorkBudget): OperationDispatcher {
  const pendingRenders = new SharedWork<unknown>();
  const runWithReview = createMcpArtboardReview(workspace);
  async function invoke<N extends OperationName>(name: N, value: unknown, actor: OperationActor): Promise<unknown> {
    actor.signal?.throwIfAborted();
    if (!operationAllowed(name, actor, mode)) throw new DesignError('forbidden', 'This operation is not available for this connection.');
    const input = operationSchemas[name].parse(value) as ParsedInput<N>;
    if (publication && name !== 'design_publish_changes' && name !== 'design_get_publication_status') await publication.metadata();
    const run = () => runWithReview(name, input, actor, () => handlers[name](input, actor));
    return name === 'design_create_comment' || name === 'design_list_comments' ? withForegroundReview(run) : run();
  }
  function execute<N extends OperationName>(name: N, input: OperationInput<N>, actor: OperationActor): Promise<OperationResult<OperationOutput<N>>>;
  function execute(name: string, input: unknown, actor: OperationActor): Promise<OperationResult<unknown>>;
  async function execute(name: string, input: unknown, actor: OperationActor): Promise<OperationResult<unknown>> {
    try {
      actor.signal?.throwIfAborted();
      if (!Object.hasOwn(operationSchemas, name)) throw new DesignError('invalid_input', 'Unknown design operation.', { field: 'name', expected: 'a tool returned by tools/list' });
      const operation = name as OperationName;
      const run = async (requestInput: unknown = input, requestActor = actor) => {
        const raw = await withSnapshotReadScope(() => invoke(operation, requestInput, requestActor));
        const value = reviewResourceLinks && reviewImageResults.has(operation) ? reviewResourceLinks.sign(raw) : raw;
        return portable(name, publication && name !== 'design_publish_changes' && name !== 'design_get_publication_status' ? await publication.decorate(name, value, requestInput) : value, requestActor);
      };
      const legacyExport = operation === 'design_get_source_export' && input !== null && typeof input === 'object' && 'exportId' in input && legacyExportIdSchema.safeParse(input.exportId).success;
      let data: unknown;
      if (mode === 'server' && operation === 'design_render') {
        // Validate each caller before sharing only simultaneous identical reads.
        if (!operationAllowed(operation, actor, mode)) throw new DesignError('forbidden', 'This operation is not available for this connection.');
        const request = operationSchemas.design_render.parse(input);
        await publication?.metadata();
        const registered = (await workspace.listWorkingCopies()).find(entry => entry.workingCopyId === request.workingCopyId);
        if (!registered) throw new DesignError('project_not_registered', 'Working copy is not registered');
        actor.signal?.throwIfAborted();
        const key = JSON.stringify([registered.projectId, request]);
        data = await pendingRenders.run(key, signal =>
          budget.run(() => run(request, { ...actor, signal }), undefined, signal), actor.signal);
      } else {
        data = mode !== 'local' && (expensive.has(operation) || legacyExport || operation === 'design_get_system' && Boolean((input as { browser?: unknown } | null)?.browser)) ? await budget.run(run, undefined, actor.signal) : await run();
      }
      return mode !== 'local' ? externalResult({ ok: true, data }) : { ok: true, data };
    } catch (error) {
      const schema = Object.hasOwn(operationSchemas, name) ? operationSchemas[name as OperationName] : undefined;
      const result = failure(inputFailure(error, schema) ?? error);
      return mode !== 'local' || actor.kind === 'agent' && name === 'design_browse_design_system' ? externalResult(result) : result;
    }
  }
  const listOperationNames = (actor?: OperationActor): OperationName[] =>
    (Object.keys(operationSchemas) as OperationName[]).filter(
      (name) =>
        (!['design_publish_changes', 'design_get_publication_status'].includes(name) || Boolean(publisher && publication)) &&
        ((mode === 'local' && !actor) || operationAllowed(name, actor ?? { kind: 'agent', trustedLocal: false }, mode)),
    );
  return {
    execute,
    listOperationNames,
    listOperations(actor) {
      return listOperationNames(actor).map((name) => ({ name, inputSchema: getOperationJsonSchema(name) }));
    },
  };
}

const operationJsonSchemaCache = new Map<OperationName, Record<string, unknown>>();
function getOperationJsonSchema(name: OperationName): Record<string, unknown> {
  let cached = operationJsonSchemaCache.get(name);
  if (!cached) {
    cached = z.toJSONSchema(operationSchemas[name], { unrepresentable: 'any', io: 'input' }) as Record<string, unknown>;
    operationJsonSchemaCache.set(name, cached);
  }
  return structuredClone(cached);
}
