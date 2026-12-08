import { approvalCommentRequestSchema } from '../../contracts/approval-comment.js';
import { DesignError, idSchema } from '../../contracts/common.js';
import type { OperationActor } from '../../contracts/operations.js';
import type { ApprovalComments } from './approval-comment.js';

export async function approvalCommentRoute(method: string | undefined, path: string, actor: OperationActor, options: {
  service: ApprovalComments; body(): Promise<unknown>; send(value: unknown): void;
  permitWorkingCopy?: (id: string) => Promise<void>;
}) {
  const match = method === 'POST' && /^\/api\/working-copies\/([^/]+)\/artboards\/([^/]+)\/approval-comment$/.exec(path);
  if (!match) return false;
  if (actor.kind !== 'human') throw new DesignError('forbidden', 'Human identity required');
  if (!actor.uiSession) throw new DesignError('invalid_input', 'A browser session is required');
  const workingCopyId = idSchema.safeParse(match[1]).data;
  const artboardId = idSchema.safeParse(match[2]).data;
  const input = approvalCommentRequestSchema.safeParse(await options.body()).data;
  if (!input || !workingCopyId || !artboardId) throw new DesignError('invalid_input', 'Invalid approval discussion request');
  await options.permitWorkingCopy?.(workingCopyId);
  options.send(await options.service.materialize(workingCopyId, artboardId, input));
  return true;
}
