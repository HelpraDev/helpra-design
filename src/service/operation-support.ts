import { z } from 'zod';
import { DesignError } from '../contracts/design-error.js';
import { operationSchemas, type OperationInput, type OperationName } from '../contracts/operations.js';
import type { ReviewService } from '../contracts/review.js';
import { withSkeletonDescription } from '../project/demo.js';
import type { ProjectWorkspace } from '../project/workspace.js';

export async function openProjectWithDescription(workspace: ProjectWorkspace, input: OperationInput<'design_open_project'>) {
  const { description, ...request } = input;
  if (!request.create || !description) return workspace.openProject(request);
  return withSkeletonDescription(description, () => workspace.openProject(request));
}

const operationJsonSchemaCache = new Map<OperationName, Record<string, unknown>>();
export function getOperationJsonSchema(name: OperationName): Record<string, unknown> {
  let cached = operationJsonSchemaCache.get(name);
  if (!cached) {
    cached = z.toJSONSchema(operationSchemas[name], { unrepresentable: 'any', io: 'input' }) as Record<string, unknown>;
    operationJsonSchemaCache.set(name, cached);
  }
  return structuredClone(cached);
}

export async function assertNoDeletedThreads(review: ReviewService, workingCopyId: string, ids: readonly string[]) {
  if (!ids.length) return;
  const targets = new Set(ids);
  let cursor: string | undefined;
  do {
    const page = await review.listComments({ workingCopyId, cursor, limit: 200, waitForOriginals: false });
    if (page.threads.some(({ thread }) => targets.has(thread.target.artboardId))) {
      throw new DesignError('forbidden', 'Agents cannot delete a page or canvas that still has comment threads');
    }
    cursor = page.nextCursor;
  } while (cursor);
}
